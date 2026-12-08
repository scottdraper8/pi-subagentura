/**
 * In-process Herdr simulator for layout adapter tests. Models one workspace
 * of tabs, each a list of panes in layout order with its own focused pane,
 * the active tab, zoom, and the CLI replies the adapter reads (`pane help`,
 * `pane layout`, `pane list`, `pane move`). Moves follow Herdr 0.9.0: a
 * tab left empty is closed, and `--no-focus` never switches tabs.
 */

import {
  LayoutCliError,
  type CliOutput,
  type CliRunOptions,
  type CliRunner,
} from "../../src/layout-adapters/membership";

/** `herdr pane help` lines the adapter reads, as printed by Herdr 0.9.0. */
export const HERDR_090_PANE_HELP = [
  "herdr pane commands:",
  "  herdr pane list [--workspace <workspace_id>]",
  "  herdr pane layout [--pane ID|--current]",
  "  herdr pane resize --direction left|right|up|down [--amount FLOAT] [--pane ID|--current]",
  "  herdr pane zoom [<pane_id>|--pane ID|--current] [--toggle|--on|--off]",
  "  herdr pane split [<pane_id>|--pane ID|--current] --direction right|down [--ratio FLOAT] [--cwd PATH] [--env KEY=VALUE] [--right-click herdr|pane] [--focus] [--no-focus]",
  "  herdr pane swap --source-pane ID --target-pane ID",
  "  herdr pane move <pane_id> --tab <tab_id> --split right|down [--target-pane ID] [--ratio FLOAT] [--focus|--no-focus]",
  "  herdr pane move <pane_id> --new-tab [--workspace ID] [--label TEXT] [--focus|--no-focus]",
  "  herdr pane close <pane_id>",
].join("\n");

interface Tab {
  readonly id: string;
  label: string;
  panes: string[];
  focus: string;
  zoomed: boolean;
}

export interface FakeHerdrCall {
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

const WORKSPACE = "w1";

function notFound(paneId: string): LayoutCliError {
  return new LayoutCliError(
    "failed",
    JSON.stringify({
      id: "cli",
      error: { code: "pane_not_found", message: `pane ${paneId} not found` },
    }),
  );
}

export class FakeHerdr {
  help = HERDR_090_PANE_HELP;
  readonly calls: FakeHerdrCall[] = [];
  tabs: Tab[] = [];
  activeTab = 0;
  private nextPane = 1;
  private nextTab = 1;
  /** Fail every command whose argv starts with these words. */
  failing: string[] | undefined;
  /** False while the user's focus is in another workspace. */
  workspaceActive = true;

  constructor() {
    this.newTab(this.newPane());
  }

  newPane(): string {
    return `${WORKSPACE}:p${this.nextPane++}`;
  }

  newTab(paneId: string, label = "shell"): Tab {
    const tab: Tab = {
      id: `${WORKSPACE}:t${this.nextTab++}`,
      label,
      panes: [paneId],
      focus: paneId,
      zoomed: false,
    };
    this.tabs.push(tab);
    return tab;
  }

  tabOf(paneId: string): Tab | undefined {
    return this.tabs.find((tab) => tab.panes.includes(paneId));
  }

  /** Split `anchor` without moving focus; returns the new pane. */
  split(anchor: string): string {
    const tab = this.tabOf(anchor)!;
    const paneId = this.newPane();
    tab.panes.splice(tab.panes.indexOf(anchor) + 1, 0, paneId);
    return paneId;
  }

  /** A hidden agent: a `--no-focus` tab of its own. */
  hidden(): string {
    const paneId = this.newPane();
    this.newTab(paneId);
    return paneId;
  }

  focusPane(paneId: string): void {
    const tab = this.tabOf(paneId)!;
    tab.focus = paneId;
    this.activeTab = this.tabs.indexOf(tab);
  }

  /** The pane the user sees focused, and the tab it is in. */
  focused(): { paneId: string; tabId: string } {
    const tab = this.tabs[this.activeTab]!;
    return { paneId: tab.focus, tabId: tab.id };
  }

  readonly runner: CliRunner = {
    run: async (args, options) => this.exec(args, options),
  };

  private exec(args: readonly string[], options: CliRunOptions): CliOutput {
    this.calls.push({
      args: [...args],
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    if (
      this.failing !== undefined &&
      this.failing.every((word, index) => args[index] === word)
    ) {
      throw new LayoutCliError("failed");
    }
    const [group, command, ...rest] = args;
    if (group === "tab" && command === "list") {
      return this.reply({
        type: "tab_list",
        tabs: this.tabs.map((tab, index) => ({
          tab_id: tab.id,
          workspace_id: WORKSPACE,
          number: index + 1,
          label: tab.label,
          focused: this.workspaceActive && index === this.activeTab,
          pane_count: tab.panes.length,
        })),
      });
    }
    if (group !== "pane") throw new LayoutCliError("failed");
    switch (command) {
      case "help":
        return { stdout: "", stderr: this.help };
      case "layout":
        return this.reply({ type: "pane_layout", layout: this.layout(rest) });
      case "list":
        return this.reply({ type: "pane_list", panes: this.list() });
      case "move":
        return this.reply({ type: "pane_move", move_result: this.move(rest) });
      default:
        throw new LayoutCliError("failed");
    }
  }

  private reply(result: Record<string, unknown>): CliOutput {
    return { stdout: JSON.stringify({ id: "cli", result }), stderr: "" };
  }

  private layout(rest: readonly string[]): Record<string, unknown> {
    const paneId = rest[rest.indexOf("--pane") + 1]!;
    const tab = this.tabOf(paneId);
    if (tab === undefined) throw notFound(paneId);
    return {
      workspace_id: WORKSPACE,
      tab_id: tab.id,
      zoomed: tab.zoomed,
      area: { x: 0, y: 0, width: 200, height: 50 },
      focused_pane_id: tab.focus,
      panes: tab.panes.map((id) => ({
        pane_id: id,
        focused: id === tab.focus,
        rect: { x: 0, y: 0, width: 1, height: 1 },
      })),
      splits: [],
    };
  }

  private list(): Record<string, unknown>[] {
    const focused = this.workspaceActive ? this.focused().paneId : undefined;
    return this.tabs.flatMap((tab) =>
      tab.panes.map((paneId) => ({
        pane_id: paneId,
        terminal_id: `terminal-${paneId}`,
        workspace_id: WORKSPACE,
        tab_id: tab.id,
        focused: paneId === focused,
      })),
    );
  }

  private take(paneId: string): void {
    const tab = this.tabOf(paneId)!;
    tab.panes = tab.panes.filter((id) => id !== paneId);
    if (tab.focus === paneId) tab.focus = tab.panes[0] ?? "";
    if (tab.panes.length > 0) return;
    const index = this.tabs.indexOf(tab);
    const active = this.tabs[this.activeTab]!;
    this.tabs.splice(index, 1);
    this.activeTab = Math.max(
      0,
      active === tab
        ? Math.min(index, this.tabs.length - 1)
        : this.tabs.indexOf(active),
    );
  }

  private move(rest: readonly string[]): Record<string, unknown> {
    const [paneId] = rest;
    const flag = (name: string): string | undefined =>
      rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
    const source = paneId === undefined ? undefined : this.tabOf(paneId);
    if (source === undefined || !rest.includes("--no-focus")) {
      throw new LayoutCliError("failed");
    }
    const unchanged = (reason: string) => ({ changed: false, reason });
    if (source.zoomed) return unchanged("zoomed_tab");
    if (rest.includes("--new-tab")) {
      this.take(paneId!);
      this.newTab(paneId!, flag("--label"));
      return { changed: true, pane: { pane_id: paneId } };
    }
    const target = this.tabs.find((tab) => tab.id === flag("--tab"));
    const anchor = flag("--target-pane");
    if (target === undefined || anchor === undefined) {
      throw new LayoutCliError("failed");
    }
    if (target === source) return unchanged("same_tab");
    if (target.zoomed) return unchanged("zoomed_tab");
    if (!target.panes.includes(anchor)) throw new LayoutCliError("failed");
    this.take(paneId!);
    target.panes.splice(target.panes.indexOf(anchor) + 1, 0, paneId!);
    return { changed: true, pane: { pane_id: paneId } };
  }
}
