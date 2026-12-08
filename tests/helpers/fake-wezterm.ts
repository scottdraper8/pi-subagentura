/**
 * In-memory `wezterm cli` for layout adapter tests. Models a mux server with
 * windows, tabs, binary split trees with one-cell dividers, per-tab active
 * panes, zoom, and one GUI client, with WezTerm's focus semantics:
 * `split-pane` (also with `--move-pane-id`) activates the inserted pane,
 * `spawn` and `move-pane-to-new-tab` add a background tab without changing
 * the active tab, removing a non-active pane keeps the tab's active pane,
 * and `activate-pane`/`zoom-pane` activate their pane.
 */

import type { WezTermRunner } from "../../src/layout-adapters/wezterm";
import { WezTermCommandError } from "../../src/layout-adapters/wezterm";

type Node =
  | { kind: "leaf"; pane: number }
  | {
      kind: "split";
      /** `h`: side by side; `v`: stacked. */
      axis: "h" | "v";
      /** Cells of the first child along the axis. */
      first: number;
      a: Node;
      b: Node;
    };

interface Tab {
  id: number;
  root: Node;
  cols: number;
  rows: number;
  active: number;
  zoomed?: number;
}

interface Window {
  id: number;
  tabs: Tab[];
  activeTab: number;
}

export interface FakeWezTermOptions {
  /** Drop these subcommands from `--help`. */
  readonly missingCommands?: readonly string[];
  /** Drop these flags from every subcommand's help. */
  readonly missingFlags?: readonly string[];
  /** Omit `left_col`/`top_row`, `is_active`, or `is_zoomed` from `list`. */
  readonly omitFields?: readonly ("geometry" | "is_active" | "is_zoomed")[];
  /** No GUI client attached (`list-clients` answers `[]`). */
  readonly noClients?: boolean;
  /** `list-clients` answers something that is not JSON. */
  readonly garbledClients?: boolean;
  /** Make `move-pane-to-new-tab` activate the new tab (a regression). */
  readonly activatingMove?: boolean;
}

const COMMANDS = [
  "list",
  "list-clients",
  "move-pane-to-new-tab",
  "split-pane",
  "spawn",
  "send-text",
  "get-text",
  "kill-pane",
  "activate-pane",
  "adjust-pane-size",
  "activate-tab",
  "set-tab-title",
  "zoom-pane",
];

const FLAGS: Record<string, readonly string[]> = {
  "split-pane": [
    "--pane-id",
    "--horizontal",
    "--left",
    "--right",
    "--top",
    "--bottom",
    "--top-level",
    "--cells",
    "--percent",
    "--cwd",
    "--move-pane-id",
  ],
  "move-pane-to-new-tab": [
    "--pane-id",
    "--window-id",
    "--new-window",
    "--workspace",
  ],
  "zoom-pane": ["--pane-id", "--zoom", "--unzoom", "--toggle"],
  "activate-pane": ["--pane-id"],
};

export class FakeWezTerm {
  readonly calls: string[][] = [];
  readonly servers: string[] = [];
  private readonly windows: Window[] = [];
  private nextPane = 0;
  private nextTab = 0;
  private nextWindow = 0;
  /** Fail the next command whose first argument matches. */
  failNext?: string;

  constructor(private readonly options: FakeWezTermOptions = {}) {}

  /** A window with one tab holding one pane; returns the pane id. */
  newWindow(cols: number, rows: number): string {
    const pane = this.nextPane++;
    const tab: Tab = {
      id: this.nextTab++,
      root: { kind: "leaf", pane },
      cols,
      rows,
      active: pane,
    };
    this.windows.push({ id: this.nextWindow++, tabs: [tab], activeTab: 0 });
    return String(pane);
  }

  readonly runner: WezTermRunner = {
    run: async (args, options) => {
      if (options.signal?.aborted === true) {
        throw new WezTermCommandError("aborted");
      }
      this.servers.push(options.server);
      return this.exec(args);
    },
    runSync: (args, options) => {
      this.servers.push(options.server);
      return this.exec(args);
    },
  };

  exec(args: readonly string[]): string {
    this.calls.push([...args]);
    if (this.failNext !== undefined && args[0] === this.failNext) {
      this.failNext = undefined;
      throw new WezTermCommandError("failed");
    }
    const [command, ...rest] = args;
    if (command === "--help") return this.help();
    if (rest.includes("--help")) return this.subHelp(command!);
    switch (command) {
      case "list":
        return this.list();
      case "list-clients":
        return this.listClients();
      case "split-pane":
        return this.split(rest);
      case "spawn":
        return this.spawn(rest);
      case "move-pane-to-new-tab":
        return this.moveToNewTab(rest);
      case "activate-pane":
        return this.activate(Number(flagValue(rest, "--pane-id")));
      case "zoom-pane":
        return this.zoom(rest);
      case "kill-pane":
        this.remove(Number(flagValue(rest, "--pane-id")));
        return "";
      default:
        throw new WezTermCommandError("failed");
    }
  }

  private help(): string {
    const commands = COMMANDS.filter(
      (command) => !this.options.missingCommands?.includes(command),
    );
    return [
      "Interact with experimental mux server",
      "",
      "Usage: wezterm cli [OPTIONS] <COMMAND>",
      "",
      "Commands:",
      ...commands.map((command) => `  ${command.padEnd(22)} does things`),
      "  help                   Print this message",
      "",
      "Options:",
      "      --no-auto-start  Don't automatically start the server",
      "  -h, --help           Print help",
      "",
    ].join("\n");
  }

  private subHelp(command: string): string {
    const flags = (FLAGS[command] ?? []).filter(
      (flag) => !this.options.missingFlags?.includes(flag),
    );
    return [
      `Usage: wezterm cli ${command} [OPTIONS]`,
      "",
      "Options:",
      ...flags.map((flag) => `      ${flag} <VALUE>  Explanation`),
      "  -h, --help  Print help",
      "",
    ].join("\n");
  }

  // -------------------------------------------------------------------------
  // Model
  // -------------------------------------------------------------------------

  private locate(pane: number): { window: Window; tab: Tab } | undefined {
    for (const window of this.windows) {
      for (const tab of window.tabs) {
        if (leaves(tab.root).includes(pane)) return { window, tab };
      }
    }
    return undefined;
  }

  private rects(tab: Tab): Map<number, Rect> {
    const out = new Map<number, Rect>();
    const walk = (node: Node, rect: Rect): void => {
      if (node.kind === "leaf") {
        out.set(node.pane, rect);
        return;
      }
      if (node.axis === "h") {
        walk(node.a, { ...rect, w: node.first });
        walk(node.b, {
          ...rect,
          x: rect.x + node.first + 1,
          w: rect.w - node.first - 1,
        });
      } else {
        walk(node.a, { ...rect, h: node.first });
        walk(node.b, {
          ...rect,
          y: rect.y + node.first + 1,
          h: rect.h - node.first - 1,
        });
      }
    };
    walk(tab.root, { x: 0, y: 0, w: tab.cols, h: tab.rows });
    return out;
  }

  private list(): string {
    const omit = new Set(this.options.omitFields ?? []);
    const rows: Record<string, unknown>[] = [];
    for (const window of this.windows) {
      for (const tab of window.tabs) {
        const rects = this.rects(tab);
        for (const pane of leaves(tab.root)) {
          const rect = rects.get(pane)!;
          rows.push({
            window_id: window.id,
            tab_id: tab.id,
            pane_id: pane,
            workspace: "default",
            size: {
              rows: rect.h,
              cols: rect.w,
              pixel_width: rect.w * 8,
              pixel_height: rect.h * 16,
              dpi: 96,
            },
            title: "bash",
            cwd: "file:///tmp",
            ...(omit.has("geometry")
              ? {}
              : { left_col: rect.x, top_row: rect.y }),
            tab_title: "",
            window_title: "",
            ...(omit.has("is_active")
              ? {}
              : { is_active: tab.active === pane }),
            ...(omit.has("is_zoomed")
              ? {}
              : { is_zoomed: tab.zoomed === pane }),
            tty_name: null,
          });
        }
      }
    }
    return JSON.stringify(rows);
  }

  /** The pane the single GUI client looks at. */
  focusedPane(): number | undefined {
    const window = this.windows[0];
    return window?.tabs[window.activeTab]?.active;
  }

  private listClients(): string {
    if (this.options.noClients === true) return "[]";
    if (this.options.garbledClients === true) return "not json";
    const focused = this.focusedPane();
    return JSON.stringify([
      {
        username: "user",
        hostname: "host",
        pid: 1,
        workspace: "default",
        ...(focused === undefined ? {} : { focused_pane_id: focused }),
      },
    ]);
  }

  /** Client focus, the active tab, and the first tab's active pane and zoom. */
  focusState(): unknown {
    const window = this.windows[0];
    const first = window?.tabs[0];
    return {
      focused: this.focusedPane(),
      activeTab: window?.tabs[window.activeTab]?.id,
      firstTab:
        first === undefined ? null : [first.id, first.active, first.zoomed],
    };
  }

  tabOf(pane: string): number | undefined {
    return this.locate(Number(pane))?.tab.id;
  }

  /** Make `pane` its tab's active pane without the CLI (a user click). */
  click(pane: string): void {
    this.activate(Number(pane));
  }

  private insert(
    anchor: number,
    pane: number,
    direction: string,
    percent: number | undefined,
    tab: Tab,
  ): void {
    const rect = this.rects(tab).get(anchor)!;
    const axis = direction === "--left" || direction === "--right" ? "h" : "v";
    const total = axis === "h" ? rect.w : rect.h;
    const size = Math.max(1, Math.floor(((total - 1) * (percent ?? 50)) / 100));
    const before = direction === "--left" || direction === "--top";
    const replace = (node: Node): Node => {
      if (node.kind === "leaf") {
        if (node.pane !== anchor) return node;
        const created: Node = { kind: "leaf", pane };
        return {
          kind: "split",
          axis,
          first: before ? size : total - 1 - size,
          a: before ? created : node,
          b: before ? node : created,
        };
      }
      return { ...node, a: replace(node.a), b: replace(node.b) };
    };
    tab.root = replace(tab.root);
    // WezTerm activates the inserted pane.
    tab.active = pane;
  }

  private split(rest: readonly string[]): string {
    const anchor = Number(flagValue(rest, "--pane-id"));
    const found = this.locate(anchor);
    if (found === undefined || found.tab.zoomed !== undefined) {
      throw new WezTermCommandError("failed");
    }
    const direction =
      ["--left", "--right", "--top", "--bottom"].find((flag) =>
        rest.includes(flag),
      ) ?? "--bottom";
    const percent = flagValue(rest, "--percent");
    const moved = flagValue(rest, "--move-pane-id");
    let pane: number;
    if (moved !== undefined) {
      pane = Number(moved);
      this.remove(pane);
    } else {
      pane = this.nextPane++;
    }
    this.insert(
      anchor,
      pane,
      direction,
      percent === undefined ? undefined : Number(percent),
      found.tab,
    );
    return `${pane}\n`;
  }

  private spawn(rest: readonly string[]): string {
    const found = this.locate(Number(flagValue(rest, "--pane-id")));
    if (found === undefined) throw new WezTermCommandError("failed");
    const pane = this.nextPane++;
    found.window.tabs.push({
      id: this.nextTab++,
      root: { kind: "leaf", pane },
      cols: found.tab.cols,
      rows: found.tab.rows,
      active: pane,
    });
    return `${pane}\n`;
  }

  private moveToNewTab(rest: readonly string[]): string {
    const pane = Number(flagValue(rest, "--pane-id"));
    const found = this.locate(pane);
    const window = this.windows.find(
      (candidate) => String(candidate.id) === flagValue(rest, "--window-id"),
    );
    if (found === undefined || window === undefined) {
      throw new WezTermCommandError("failed");
    }
    const { cols, rows } = found.tab;
    this.remove(pane);
    window.tabs.push({
      id: this.nextTab++,
      root: { kind: "leaf", pane },
      cols,
      rows,
      active: pane,
    });
    if (this.options.activatingMove === true) {
      window.activeTab = window.tabs.length - 1;
    }
    return "";
  }

  private activate(pane: number): string {
    const found = this.locate(pane);
    if (found === undefined) throw new WezTermCommandError("failed");
    found.tab.active = pane;
    found.window.activeTab = found.window.tabs.indexOf(found.tab);
    return "";
  }

  private zoom(rest: readonly string[]): string {
    const pane = Number(flagValue(rest, "--pane-id"));
    const found = this.locate(pane);
    if (found === undefined) throw new WezTermCommandError("failed");
    if (rest.includes("--unzoom")) {
      found.tab.zoomed = undefined;
      return "";
    }
    found.tab.zoomed = pane;
    found.tab.active = pane;
    return "";
  }

  /** Remove a pane; its sibling takes the space, as in WezTerm. */
  private remove(pane: number): void {
    const found = this.locate(pane);
    if (found === undefined) throw new WezTermCommandError("failed");
    const { window, tab } = found;
    const prune = (node: Node): Node | undefined => {
      if (node.kind === "leaf") return node.pane === pane ? undefined : node;
      const a = prune(node.a);
      const b = prune(node.b);
      if (a === undefined) return b;
      if (b === undefined) return a;
      return { ...node, a, b };
    };
    const root = prune(tab.root);
    if (tab.zoomed === pane) tab.zoomed = undefined;
    if (root === undefined) {
      const index = window.tabs.indexOf(tab);
      window.tabs.splice(index, 1);
      if (window.activeTab >= window.tabs.length) {
        window.activeTab = Math.max(0, window.tabs.length - 1);
      } else if (index < window.activeTab) {
        window.activeTab -= 1;
      }
      return;
    }
    tab.root = root;
    if (tab.active === pane) tab.active = leaves(root)[0]!;
  }
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function leaves(node: Node): number[] {
  return node.kind === "leaf"
    ? [node.pane]
    : [...leaves(node.a), ...leaves(node.b)];
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
