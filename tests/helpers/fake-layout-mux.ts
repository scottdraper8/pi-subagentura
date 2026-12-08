/**
 * In-memory tmux simulator for layout adapter tests. It interprets the argv
 * subset the tmux layout adapter and `TmuxMultiplexer.createPane` send, and
 * models what matters for layouts: the layout tree (using tmux's own split
 * and close reflow from the adapter's layout model), window pane list order
 * (the select-layout assignment order), active pane and window semantics,
 * attached sessions, zoom, floating panes (3.8 mode), and both layout string
 * formats. Differential tests compare it with a real tmux server.
 */

import {
  TmuxCommandError,
  type TmuxRunner,
} from "../../src/layout-adapters/tmux";
import {
  assignPanes,
  fixOffsets,
  layoutChecksum,
  layoutConsistent,
  layoutPanes,
  parseLayout,
  removePane,
  scaleLayout,
  serializeLayout,
  splitPane,
  swapPanes,
  type LayoutNode,
  type PaneNode,
  type Rect,
} from "../../src/layout-adapters/tmux-layout";

export interface FakeWindow {
  readonly id: string;
  index: number;
  sessionId: string;
  name: string;
  root: LayoutNode;
  /** Pane list order, including floating panes. */
  panes: string[];
  floating: Map<string, Rect>;
  active: string;
  zoomed: boolean;
  options: Map<string, string>;
}

export interface FakeSession {
  readonly id: string;
  name: string;
  attached: number;
  windows: string[];
  current: string;
}

export interface FakeTmuxOptions {
  /** `3.8` switches `window_layout` to JSON and enables floating panes. */
  readonly version?: string;
}

class FakeError extends TmuxCommandError {
  constructor(readonly detail: string) {
    super("failed");
  }
}

function fail(detail: string): never {
  throw new FakeError(detail);
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface Parsed {
  readonly flags: Map<string, string | true>;
  readonly rest: string[];
}

function parseArgs(
  args: readonly string[],
  withValue: string,
  bare: string,
): Parsed {
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (rest.length > 0 || !arg.startsWith("-") || arg === "-") {
      rest.push(arg);
      continue;
    }
    for (let at = 1; at < arg.length; at += 1) {
      const flag = arg[at]!;
      if (withValue.includes(flag)) {
        const value =
          at + 1 < arg.length ? arg.slice(at + 1) : args[(index += 1)];
        if (value === undefined) fail(`missing value for -${flag}`);
        flags.set(flag, value);
        break;
      }
      if (!bare.includes(flag)) fail(`unknown flag -${flag}`);
      flags.set(flag, true);
    }
  }
  return { flags, rest };
}

function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

/** Split tmux command text (if-shell branches) into argv. */
export function tokenizeCommand(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) fail("unterminated quote");
      current += text.slice(index + 1, end);
      index = end;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) tokens.push(current);
  return tokens;
}

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

interface FormatContext {
  readonly session?: FakeSession;
  readonly window?: FakeWindow;
  readonly paneId?: string;
}

function matchBrace(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "#" && text[index + 1] === "{") {
      depth += 1;
      index += 1;
    } else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return fail("unterminated format");
}

function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "#" && text[index + 1] === "{") {
      depth += 1;
      index += 1;
    } else if (text[index] === "}") depth -= 1;
    else if (text[index] === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** fnmatch with `*` only, which is all the adapter's patterns use. */
function globMatch(pattern: string, text: string): boolean {
  const parts = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`, "s").test(text);
}

function truthy(value: string): boolean {
  return value !== "" && value !== "0";
}

// ---------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------

const BASE_NATIVE = new Set([
  "tiled",
  "even-horizontal",
  "even-vertical",
  "main-horizontal",
  "main-vertical",
]);

export class FakeTmux {
  readonly version: string;
  readonly sessions = new Map<string, FakeSession>();
  readonly windows = new Map<string, FakeWindow>();
  readonly titles = new Map<string, string>();
  /** Every command run, after socket options are stripped. */
  readonly calls: string[][] = [];
  /** Return true to make the matching command fail before it runs. */
  failWhen?: (argv: readonly string[]) => boolean;
  private nextPane = 0;
  private nextWindow = 0;
  private nextSession = 0;

  constructor(options: FakeTmuxOptions = {}) {
    this.version = options.version ?? "3.4";
  }

  private atLeast(minor: number): boolean {
    const [major, at] = this.version.split(".").map(Number) as [number, number];
    return major > 3 || (major === 3 && at >= minor);
  }

  /** tmux 3.8 prints `window_layout` as JSON. */
  get json(): boolean {
    return this.atLeast(8);
  }

  /** tmux 3.7 added floating panes. */
  get floatingPanes(): boolean {
    return this.atLeast(7);
  }

  // -------------------------------------------------------------------------
  // Direct setup and inspection
  // -------------------------------------------------------------------------

  newSession(
    name: string,
    w = 120,
    h = 40,
  ): { sessionId: string; windowId: string; paneId: string } {
    const sessionId = `$${this.nextSession++}`;
    const session: FakeSession = {
      id: sessionId,
      name,
      attached: 0,
      windows: [],
      current: "",
    };
    this.sessions.set(sessionId, session);
    const { windowId, paneId } = this.createWindow(session, 0, name, w, h);
    session.current = windowId;
    return { sessionId, windowId, paneId };
  }

  attach(sessionId: string, attached = true): void {
    this.session(sessionId).attached = attached ? 1 : 0;
  }

  addFloating(windowId: string, rect: Rect): string {
    if (!this.floatingPanes) fail("floating panes need tmux 3.7");
    const window = this.window(windowId);
    const paneId = `%${this.nextPane++}`;
    window.panes.push(paneId);
    window.floating.set(paneId, rect);
    return paneId;
  }

  paneWindow(paneId: string): FakeWindow {
    for (const window of this.windows.values()) {
      if (window.panes.includes(paneId)) return window;
    }
    return fail(`can't find pane: ${paneId}`);
  }

  hasPane(paneId: string): boolean {
    return [...this.windows.values()].some((w) => w.panes.includes(paneId));
  }

  tiled(window: FakeWindow): string[] {
    return window.panes.filter((paneId) => !window.floating.has(paneId));
  }

  /** Active pane of the active window of every attached session. */
  engaged(): string[] {
    return [...this.sessions.values()]
      .filter((session) => session.attached > 0)
      .map((session) => this.window(session.current).active);
  }

  /** Active panes of every window, for focus-neutrality checks. */
  focusState(): Record<string, string> {
    const state: Record<string, string> = {};
    for (const session of this.sessions.values()) {
      state[session.id] = session.current;
    }
    for (const window of this.windows.values())
      state[window.id] = window.active;
    return state;
  }

  layoutString(window: FakeWindow): string {
    if (this.json) return this.jsonLayout(window);
    if (window.floating.size === 0) return serializeLayout(window.root);
    // tmux 3.7's layout_dump appends floating panes as `<cell,cell>`.
    const floating = [...window.floating]
      .map(([paneId, r]) => `${r.w}x${r.h},${r.x},${r.y},${paneId.slice(1)}`)
      .join(",");
    const body = `${serializeLayout(window.root).slice(5)}<${floating}>`;
    return `${layoutChecksum(body)},${body}`;
  }

  readonly runner: TmuxRunner = {
    run: async (args, options) => {
      if (options.signal?.aborted === true) {
        throw new TmuxCommandError("aborted");
      }
      return this.exec(args);
    },
    runSync: (args) => this.exec(args),
  };

  /** Run a tmux argv (socket options allowed); throws on command errors. */
  exec(argv: readonly string[]): string {
    let args = [...argv];
    while (args[0] === "-L" || args[0] === "-S" || args[0] === "-f") {
      args = args.slice(2);
    }
    if (args[0] === "-V") return `tmux ${this.version}\n`;
    let output = "";
    let command: string[] = [];
    for (const arg of [...args, ";"]) {
      if (arg !== ";") {
        command.push(arg);
        continue;
      }
      if (command.length > 0) output += this.command(command);
      command = [];
    }
    return output;
  }

  private command(argv: readonly string[]): string {
    this.calls.push([...argv]);
    if (this.failWhen?.(argv) === true) fail("injected failure");
    const [name, ...args] = argv as [string, ...string[]];
    switch (name) {
      case "list-panes":
        return this.listPanes(parseArgs(args, "tF", "as"));
      case "list-windows":
        return this.listWindows(parseArgs(args, "tF", "a"));
      case "display-message":
      case "display":
        return this.display(parseArgs(args, "tcF", "p"));
      case "split-window":
      case "splitw":
        return this.splitWindow(parseArgs(args, "tlcF", "dhvbPf"));
      case "new-window":
        return this.newWindow(parseArgs(args, "tncF", "dP"));
      case "break-pane":
        return this.breakPane(parseArgs(args, "stnF", "dP"));
      case "join-pane":
        return this.joinPane(parseArgs(args, "stl", "dhvb"));
      case "swap-pane":
        return this.swapPane(parseArgs(args, "st", "d"));
      case "select-layout":
        return this.selectLayout(parseArgs(args, "t", ""));
      case "resize-pane":
        return this.resizePane(parseArgs(args, "txy", "Z"));
      case "resize-window":
        return this.resizeWindow(parseArgs(args, "txy", ""));
      case "select-pane":
        return this.selectPane(parseArgs(args, "tT", ""));
      case "select-window":
        return this.selectWindow(parseArgs(args, "t", ""));
      case "set-option":
        return this.setOption(parseArgs(args, "t", "w"));
      case "if-shell":
        return this.ifShell(parseArgs(args, "t", "F"));
      case "kill-pane":
        return this.killPane(parseArgs(args, "t", ""));
      default:
        return fail(`unknown command ${name}`);
    }
  }

  // -------------------------------------------------------------------------
  // Lookup
  // -------------------------------------------------------------------------

  session(id: string): FakeSession {
    return this.sessions.get(id) ?? fail(`can't find session: ${id}`);
  }

  window(id: string): FakeWindow {
    return this.windows.get(id) ?? fail(`can't find window: ${id}`);
  }

  private sessionByTarget(target: string): FakeSession {
    const name = target.replace(/^=/, "");
    if (name.startsWith("$")) return this.session(name);
    const found = [...this.sessions.values()].find((s) => s.name === name);
    return found ?? fail(`can't find session: ${name}`);
  }

  /** Resolve a target to a pane, its window, and its session. */
  private resolve(target: string | undefined): {
    session: FakeSession;
    window: FakeWindow;
    paneId: string;
  } {
    if (target === undefined) fail("no current target");
    if (target.startsWith("%")) {
      const window = this.paneWindow(target);
      return {
        session: this.session(window.sessionId),
        window,
        paneId: target,
      };
    }
    if (target.startsWith("@")) {
      const window = this.window(target);
      return {
        session: this.session(window.sessionId),
        window,
        paneId: window.active,
      };
    }
    const [sessionPart, windowPart] = target.split(":");
    const session = this.sessionByTarget(sessionPart!);
    const window =
      windowPart === undefined || windowPart === ""
        ? this.window(session.current)
        : this.windowByIndex(session, Number(windowPart));
    return { session, window, paneId: window.active };
  }

  private windowByIndex(session: FakeSession, index: number): FakeWindow {
    const id = session.windows.find((w) => this.window(w).index === index);
    return id === undefined ? fail("can't find window") : this.window(id);
  }

  private freeIndex(session: FakeSession): number {
    const used = new Set(session.windows.map((w) => this.window(w).index));
    let index = 0;
    while (used.has(index)) index += 1;
    return index;
  }

  private createWindow(
    session: FakeSession,
    index: number,
    name: string,
    w: number,
    h: number,
    paneId = `%${this.nextPane++}`,
  ): { windowId: string; paneId: string } {
    const windowId = `@${this.nextWindow++}`;
    const root: PaneNode = { kind: "pane", paneId, x: 0, y: 0, w, h };
    this.windows.set(windowId, {
      id: windowId,
      index,
      sessionId: session.id,
      name,
      root,
      panes: [paneId],
      floating: new Map(),
      active: paneId,
      zoomed: false,
      options: new Map(),
    });
    session.windows.push(windowId);
    session.windows.sort((a, b) => this.window(a).index - this.window(b).index);
    return { windowId, paneId };
  }

  // -------------------------------------------------------------------------
  // Formats
  // -------------------------------------------------------------------------

  private variable(name: string, ctx: FormatContext): string {
    const { session, window, paneId } = ctx;
    if (name.startsWith("@")) return window?.options.get(name) ?? "";
    const rect = (): Rect | undefined => {
      if (window === undefined || paneId === undefined) return undefined;
      const floating = window.floating.get(paneId);
      if (floating !== undefined) return floating;
      if (window.zoomed && paneId === window.active) {
        return { x: 0, y: 0, w: window.root.w, h: window.root.h };
      }
      return layoutPanes(window.root).find((p) => p.paneId === paneId);
    };
    switch (name) {
      case "pane_id":
        return paneId ?? "";
      case "pane_index":
        return String(window?.panes.indexOf(paneId ?? "") ?? "");
      case "pane_left":
        return String(rect()?.x ?? "");
      case "pane_top":
        return String(rect()?.y ?? "");
      case "pane_width":
        return String(rect()?.w ?? "");
      case "pane_height":
        return String(rect()?.h ?? "");
      case "pane_active":
        return window?.active === paneId ? "1" : "0";
      case "version":
        return this.version;
      case "pane_floating_flag":
        if (!this.floatingPanes) return "";
        return window?.floating.has(paneId ?? "") === true ? "1" : "0";
      case "session_id":
        return session?.id ?? "";
      case "session_name":
        return session?.name ?? "";
      case "session_attached":
        return String(session?.attached ?? 0);
      case "window_id":
        return window?.id ?? "";
      case "window_index":
        return String(window?.index ?? "");
      case "window_name":
        return window?.name ?? "";
      case "window_active":
        return session !== undefined && session.current === window?.id
          ? "1"
          : "0";
      case "window_zoomed_flag":
        return window?.zoomed === true ? "1" : "0";
      case "window_panes":
        return String(window?.panes.length ?? "");
      case "window_width":
        return String(window?.root.w ?? "");
      case "window_height":
        return String(window?.root.h ?? "");
      case "window_layout":
        return window === undefined ? "" : this.layoutString(window);
      default:
        return fail(`unsupported format ${name}`);
    }
  }

  expand(format: string, ctx: FormatContext): string {
    let output = "";
    for (let index = 0; index < format.length; index += 1) {
      if (format[index] !== "#" || format[index + 1] !== "{") {
        output += format[index];
        continue;
      }
      const end = matchBrace(format, index);
      output += this.directive(format.slice(index + 2, end), ctx);
      index = end;
    }
    return output;
  }

  private directive(body: string, ctx: FormatContext): string {
    if (body.startsWith("S:")) {
      return [...this.sessions.values()]
        .map((session) =>
          this.expand(body.slice(2), {
            session,
            window: this.window(session.current),
          }),
        )
        .join("");
    }
    if (body.startsWith("W:")) {
      const session = ctx.session ?? fail("no session");
      return session.windows
        .map((id) =>
          this.expand(body.slice(2), { session, window: this.window(id) }),
        )
        .join("");
    }
    if (body.startsWith("P:")) {
      const window = ctx.window ?? fail("no window");
      // tmux 3.8 loops in creation order; older versions in list order.
      const order = this.json
        ? [...window.panes].sort(
            (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
          )
        : window.panes;
      return order
        .map((paneId) => this.expand(body.slice(2), { ...ctx, paneId }))
        .join("");
    }
    if (body.startsWith("m:")) {
      const [pattern = "", text = ""] = splitTop(body.slice(2));
      return globMatch(this.expand(pattern, ctx), this.expand(text, ctx))
        ? "1"
        : "0";
    }
    const trim = /^=(\d+):(.*)$/s.exec(body);
    if (trim !== null) {
      return this.value(trim[2]!, ctx).slice(0, Number(trim[1]));
    }
    if (body.startsWith("==:")) {
      const [a = "", b = ""] = splitTop(body.slice(3));
      return this.expand(a, ctx) === this.expand(b, ctx) ? "1" : "0";
    }
    if (body.startsWith("?")) {
      const [cond = "", yes = "", no = ""] = splitTop(body.slice(1));
      return truthy(this.value(cond, ctx))
        ? this.expand(yes, ctx)
        : this.expand(no, ctx);
    }
    return this.variable(body, ctx);
  }

  private value(text: string, ctx: FormatContext): string {
    return text.startsWith("#{")
      ? this.expand(text, ctx)
      : this.variable(text, ctx);
  }

  private jsonLayout(window: FakeWindow): string {
    const node = (cell: LayoutNode): Record<string, unknown> => {
      const base = { w: cell.w, h: cell.h, x: cell.x, y: cell.y };
      if (cell.kind === "pane") {
        return {
          t: "p",
          ...base,
          ...(cell.paneId === window.active ? { a: true } : {}),
          i: window.panes.indexOf(cell.paneId),
          I: cell.paneId,
        };
      }
      return {
        t: cell.kind === "row" ? "h" : "v",
        ...base,
        c: cell.children.map(node),
      };
    };
    const floating = [...window.floating].map(([paneId, rect]) => ({
      t: "p",
      ...rect,
      i: window.panes.indexOf(paneId),
      z: 0,
      I: paneId,
    }));
    let root = node(window.root);
    if (floating.length > 0) {
      root =
        root["t"] === "p"
          ? {
              t: "v",
              w: window.root.w,
              h: window.root.h,
              x: 0,
              y: 0,
              c: [root, ...floating],
            }
          : { ...root, c: [...(root["c"] as unknown[]), ...floating] };
    }
    return JSON.stringify({ V: 2, L: root });
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private listPanes(parsed: Parsed): string {
    const format = flag(parsed, "F") ?? "#{pane_id}";
    const lines: string[] = [];
    const emit = (session: FakeSession, window: FakeWindow): void => {
      for (const paneId of window.panes) {
        lines.push(this.expand(format, { session, window, paneId }));
      }
    };
    if (parsed.flags.has("a")) {
      for (const session of this.sessions.values()) {
        for (const windowId of session.windows) {
          emit(session, this.window(windowId));
        }
      }
    } else {
      const { session, window } = this.resolve(flag(parsed, "t"));
      if (parsed.flags.has("s")) {
        for (const windowId of session.windows)
          emit(session, this.window(windowId));
      } else emit(session, window);
    }
    return lines.map((line) => `${line}\n`).join("");
  }

  private listWindows(parsed: Parsed): string {
    const format = flag(parsed, "F") ?? "#{window_id}";
    const lines: string[] = [];
    for (const session of this.sessions.values()) {
      for (const windowId of session.windows) {
        const window = this.window(windowId);
        lines.push(
          this.expand(format, { session, window, paneId: window.active }),
        );
      }
    }
    return lines.map((line) => `${line}\n`).join("");
  }

  private display(parsed: Parsed): string {
    const format = parsed.rest.join(" ");
    const target = flag(parsed, "t");
    const ctx = target === undefined ? {} : this.resolve(target);
    const text = this.expand(format, ctx);
    return parsed.flags.has("p") ? `${text}\n` : "";
  }

  private sizeArg(
    value: string | undefined,
    extent: number,
  ): number | undefined {
    if (value === undefined) return undefined;
    if (value.endsWith("%")) {
      return Math.floor((extent * Number(value.slice(0, -1))) / 100);
    }
    return Number(value);
  }

  private printed(
    parsed: Parsed,
    session: FakeSession,
    window: FakeWindow,
    paneId: string,
    fallback: string,
  ): string {
    if (!parsed.flags.has("P")) return "";
    const format = flag(parsed, "F") ?? fallback;
    return `${this.expand(format, { session, window, paneId })}\n`;
  }

  private insertSplit(
    window: FakeWindow,
    target: string,
    paneId: string,
    kind: "row" | "column",
    before: boolean,
    sizeText: string | undefined,
  ): void {
    const cell = layoutPanes(window.root).find((p) => p.paneId === target);
    if (cell === undefined) fail("target pane is not tiled");
    const size = this.sizeArg(sizeText, kind === "row" ? cell.w : cell.h);
    const root = splitPane(window.root, {
      target,
      paneId,
      kind,
      before,
      ...(size === undefined ? {} : { size }),
    });
    if (root === undefined) fail("create pane failed: pane too small");
    window.root = fixOffsets(root);
    const at = window.panes.indexOf(target);
    window.panes.splice(before ? at : at + 1, 0, paneId);
  }

  private splitWindow(parsed: Parsed): string {
    const { session, window, paneId: target } = this.resolve(flag(parsed, "t"));
    window.zoomed = false;
    const paneId = `%${this.nextPane++}`;
    const kind = parsed.flags.has("h") ? "row" : "column";
    this.insertSplit(
      window,
      target,
      paneId,
      kind,
      parsed.flags.has("b"),
      flag(parsed, "l"),
    );
    if (!parsed.flags.has("d")) window.active = paneId;
    return this.printed(
      parsed,
      session,
      window,
      paneId,
      "#{session_name}:#{window_index}.#{pane_index}",
    );
  }

  private newWindow(parsed: Parsed): string {
    const target = flag(parsed, "t");
    const session =
      target === undefined
        ? ([...this.sessions.values()][0] ?? fail("no sessions"))
        : this.resolve(target).session;
    const size = this.window(session.current).root;
    const { windowId, paneId } = this.createWindow(
      session,
      this.freeIndex(session),
      flag(parsed, "n") ?? "zsh",
      size.w,
      size.h,
    );
    if (!parsed.flags.has("d")) session.current = windowId;
    return this.printed(
      parsed,
      session,
      this.window(windowId),
      paneId,
      "#{session_name}:#{window_index}",
    );
  }

  /** Detach a pane from its window as tmux's window_lost_pane does. */
  private detachPane(window: FakeWindow, paneId: string): void {
    const at = window.panes.indexOf(paneId);
    window.panes.splice(at, 1);
    if (window.floating.delete(paneId)) {
      // Floating panes are not part of the tiled layout.
    } else {
      const root = removePane(
        window.root,
        paneId,
        this.json ? "next" : "previous",
      );
      if (root !== undefined) window.root = root;
    }
    if (window.active === paneId) {
      window.active = window.panes[at - 1] ?? window.panes[at] ?? "";
    }
    if (window.panes.length === 0) this.destroyWindow(window);
  }

  private destroyWindow(window: FakeWindow): void {
    this.windows.delete(window.id);
    const session = this.session(window.sessionId);
    session.windows = session.windows.filter((id) => id !== window.id);
    if (session.current === window.id) {
      session.current = session.windows[0] ?? "";
    }
    if (session.windows.length === 0) this.sessions.delete(session.id);
  }

  private breakPane(parsed: Parsed): string {
    const source = this.resolve(flag(parsed, "s"));
    const dest = this.resolve(flag(parsed, "t") ?? source.session.id).session;
    const { window, paneId } = source;
    window.zoomed = false;
    if (window.panes.length === 1) fail("single-pane break is not modelled");
    const { w, h } = window.root;
    this.detachPane(window, paneId);
    this.nextWindow += 0;
    const { windowId } = this.createWindow(
      dest,
      this.freeIndex(dest),
      flag(parsed, "n") ?? "zsh",
      w,
      h,
      paneId,
    );
    if (!parsed.flags.has("d")) dest.current = windowId;
    return this.printed(
      parsed,
      dest,
      this.window(windowId),
      paneId,
      "#{session_name}:#{window_index}.#{pane_index}",
    );
  }

  private joinPane(parsed: Parsed): string {
    const source = this.resolve(flag(parsed, "s"));
    const dest = this.resolve(flag(parsed, "t"));
    if (source.paneId === dest.paneId) fail("same pane");
    dest.window.zoomed = false;
    source.window.zoomed = false;
    const placeholder = `%join-${source.paneId}`;
    this.insertSplit(
      dest.window,
      dest.paneId,
      placeholder,
      parsed.flags.has("h") ? "row" : "column",
      parsed.flags.has("b"),
      flag(parsed, "l"),
    );
    // tmux splits the destination first, then closes the source cell.
    this.detachPane(source.window, source.paneId);
    const window = dest.window;
    window.root = swapPanes(window.root, placeholder, source.paneId);
    window.panes[window.panes.indexOf(placeholder)] = source.paneId;
    if (!parsed.flags.has("d")) {
      window.active = source.paneId;
      dest.session.current = window.id;
    }
    return "";
  }

  private swapPane(parsed: Parsed): string {
    const a = this.resolve(flag(parsed, "s"));
    const b = this.resolve(flag(parsed, "t"));
    if (a.paneId === b.paneId) return "";
    a.window.zoomed = false;
    b.window.zoomed = false;
    const srcW = a.window;
    const dstW = b.window;
    if (srcW === dstW) {
      srcW.root = swapPanes(srcW.root, a.paneId, b.paneId);
      const ia = srcW.panes.indexOf(a.paneId);
      const ib = srcW.panes.indexOf(b.paneId);
      srcW.panes[ia] = b.paneId;
      srcW.panes[ib] = a.paneId;
    } else {
      srcW.root = swapPanes(srcW.root, a.paneId, b.paneId);
      dstW.root = swapPanes(dstW.root, a.paneId, b.paneId);
      srcW.panes[srcW.panes.indexOf(a.paneId)] = b.paneId;
      dstW.panes[dstW.panes.indexOf(b.paneId)] = a.paneId;
    }
    // tmux 3.4 cmd-swap-pane.c, including its same-window asymmetry.
    if (parsed.flags.has("d")) {
      if (srcW.active === a.paneId) srcW.active = b.paneId;
      if (dstW.active === b.paneId) dstW.active = a.paneId;
    } else if (srcW !== dstW) {
      srcW.active = b.paneId;
      dstW.active = a.paneId;
    } else srcW.active = b.paneId;
    return "";
  }

  private nativeLayout(window: FakeWindow, name: string): LayoutNode {
    const panes = this.tiled(window);
    const { w, h } = window.root;
    const even = (kind: "row" | "column"): LayoutNode =>
      ({
        kind,
        x: 0,
        y: 0,
        w,
        h,
        children: panes.map((paneId) => ({
          kind: "pane" as const,
          paneId,
          x: 0,
          y: 0,
          w: kind === "row" ? 1 : w,
          h: kind === "row" ? h : 1,
        })),
      }) as LayoutNode;
    if (panes.length === 1) {
      return { kind: "pane", paneId: panes[0]!, x: 0, y: 0, w, h };
    }
    const kind =
      name === "even-horizontal" || name === "main-vertical" ? "row" : "column";
    const scaled = scaleLayout(even(kind), w, h);
    return scaled ?? fail("window too small for layout");
  }

  private selectLayout(parsed: Parsed): string {
    const { window } = this.resolve(flag(parsed, "t"));
    const name = parsed.rest[0] ?? fail("missing layout");
    window.zoomed = false;
    if (BASE_NATIVE.has(name)) {
      window.root = this.nativeLayout(window, name);
      return "";
    }
    if (name.startsWith("{")) fail("JSON layouts are not modelled");
    let parsedLayout;
    try {
      parsedLayout = parseLayout(name);
    } catch {
      return fail("invalid layout");
    }
    const tiled = this.tiled(window);
    const cells = layoutPanes(parsedLayout.root);
    if (cells.length !== tiled.length) {
      fail(`have ${tiled.length} panes but need ${cells.length}`);
    }
    if (!layoutConsistent(parsedLayout.root)) {
      fail("size mismatch after applying layout");
    }
    // tmux resizes the window to the layout and assigns panes in list order.
    window.root = fixOffsets(assignPanes(parsedLayout.root, tiled));
    return "";
  }

  private resizePane(parsed: Parsed): string {
    const { window, paneId } = this.resolve(flag(parsed, "t"));
    if (parsed.flags.has("Z")) {
      if (window.zoomed) window.zoomed = false;
      else if (this.tiled(window).length > 1) {
        window.zoomed = true;
        window.active = paneId;
      }
      return "";
    }
    window.zoomed = false;
    const x = flag(parsed, "x");
    const y = flag(parsed, "y");
    if (x !== undefined) this.resizeAlong(window, paneId, "row", Number(x));
    if (y !== undefined) this.resizeAlong(window, paneId, "column", Number(y));
    return "";
  }

  /**
   * Simplified resize: move the border after (or, for a last child, before)
   * the pane's ancestor in the nearest split of the given direction.
   */
  private resizeAlong(
    window: FakeWindow,
    paneId: string,
    kind: "row" | "column",
    size: number,
  ): void {
    const visit = (node: LayoutNode): LayoutNode => {
      if (node.kind === "pane") return node;
      const index = node.children.findIndex((child) =>
        layoutPanes(child).some((p) => p.paneId === paneId),
      );
      if (index < 0) return node;
      if (node.kind !== kind) {
        const children = [...node.children];
        children[index] = visit(children[index]!);
        return { ...node, children };
      }
      const other = index + 1 < node.children.length ? index + 1 : index - 1;
      if (other < 0) return node;
      const along = (n: LayoutNode): number => (kind === "row" ? n.w : n.h);
      const mine = node.children[index]!;
      const theirs = node.children[other]!;
      const total = along(mine) + along(theirs);
      const next = Math.max(1, Math.min(total - 1, size));
      const children = [...node.children];
      const scale = (n: LayoutNode, extent: number): LayoutNode =>
        scaleLayout(
          n,
          kind === "row" ? extent : n.w,
          kind === "row" ? n.h : extent,
        ) ?? n;
      children[index] = scale(mine, next);
      children[other] = scale(theirs, total - next);
      return { ...node, children };
    };
    window.root = fixOffsets(visit(window.root));
  }

  private resizeWindow(parsed: Parsed): string {
    const { window } = this.resolve(flag(parsed, "t"));
    const w = Number(flag(parsed, "x") ?? window.root.w);
    const h = Number(flag(parsed, "y") ?? window.root.h);
    window.root = scaleLayout(window.root, w, h) ?? fail("window too small");
    return "";
  }

  private selectPane(parsed: Parsed): string {
    const { window, paneId } = this.resolve(flag(parsed, "t"));
    const title = flag(parsed, "T");
    if (title !== undefined) {
      this.titles.set(paneId, title);
      return "";
    }
    window.active = paneId;
    return "";
  }

  private selectWindow(parsed: Parsed): string {
    const { session, window } = this.resolve(flag(parsed, "t"));
    session.current = window.id;
    return "";
  }

  private setOption(parsed: Parsed): string {
    const { window } = this.resolve(flag(parsed, "t"));
    const [name, value] = parsed.rest;
    if (!parsed.flags.has("w") || name === undefined || value === undefined) {
      fail("only window options are modelled");
    }
    window.options.set(name, value);
    return "";
  }

  private ifShell(parsed: Parsed): string {
    if (!parsed.flags.has("F")) fail("only if-shell -F is modelled");
    const [condition, yes, no] = parsed.rest;
    if (condition === undefined || yes === undefined) fail("bad if-shell");
    const target = flag(parsed, "t");
    const ctx = target === undefined ? {} : this.resolve(target);
    const chosen = truthy(this.expand(condition, ctx)) ? yes : no;
    if (chosen === undefined) return "";
    let output = "";
    let command: string[] = [];
    for (const token of [...tokenizeCommand(chosen), ";"]) {
      if (token !== ";") command.push(token);
      else if (command.length > 0) {
        output += this.command(command);
        command = [];
      }
    }
    return output;
  }

  private killPane(parsed: Parsed): string {
    const { window, paneId } = this.resolve(flag(parsed, "t"));
    this.detachPane(window, paneId);
    return "";
  }
}
