import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import registerExtension from "../src/subagent";

const REPO = resolve(fileURLToPath(import.meta.url), "..", "..");
const README = readFileSync(resolve(REPO, "README.md"), "utf8");

function section(start: string, end: string): string {
  const startIndex = README.indexOf(start);
  const endIndex = README.indexOf(end, startIndex + start.length);
  expect(startIndex, `README is missing ${start}`).toBeGreaterThanOrEqual(0);
  expect(endIndex, `README is missing ${end}`).toBeGreaterThan(startIndex);
  return README.slice(startIndex, endIndex);
}

const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];

/** Register the extension as a root session, whatever the test env says. */
function registerAsRoot(api: object): void {
  const previousChild = process.env.PI_SUBAGENTURA_CHILD;
  delete process.env.PI_SUBAGENTURA_CHILD;
  try {
    registerExtension(api as any);
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
    else process.env.PI_SUBAGENTURA_CHILD = previousChild;
  }
}

describe("README public surface", () => {
  it("inventories every registered public tool and slash command", () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const flags: string[] = [];
    const api = {
      registerTool: vi.fn((tool: { name: string }) => tools.push(tool.name)),
      registerCommand: vi.fn((name: string) => commands.push(name)),
      registerShortcut: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerFlag: vi.fn((name: string) => flags.push(name)),
      getFlag: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    };
    registerAsRoot(api);

    const toolInventory = section(
      "## Agent-facing tools",
      "## How it compares",
    );
    const commandInventory = section(
      "## User commands",
      "## Agent-facing tools",
    );
    const orchestrationDefaults = section(
      "## Bundled orchestration defaults",
      "## Cancellation context snapshots",
    );
    for (const name of tools) {
      expect(toolInventory, `Missing tool inventory row for ${name}`).toContain(
        `| \`${name}\``,
      );
    }
    for (const name of commands) {
      expect(
        commandInventory,
        `Missing command inventory row for /${name}`,
      ).toContain(`| \`/${name}\``);
    }
    for (const name of flags) {
      expect(
        orchestrationDefaults,
        `Missing flag documentation for --${name}`,
      ).toContain(`--${name}`);
    }
  });

  it("documents every extension setting and their count", () => {
    const settings = new Set<string>();
    const api = {
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      events: {
        on: vi.fn(),
        emit: vi.fn((channel: string, data: unknown) => {
          if (channel !== "pi-extension-settings:register") return;
          const payload = data as { settings: { id: string }[] };
          for (const setting of payload.settings) settings.add(setting.id);
        }),
      },
    };
    registerAsRoot(api);

    const settingsSection = section(
      "### Extension settings",
      "#### See the thin-router flow",
    );
    expect(settings.size).toBeGreaterThan(0);
    expect(settingsSection).toContain(
      `exposes ${NUMBER_WORDS[settings.size]} settings`,
    );
    for (const id of settings) {
      expect(
        settingsSection,
        `Missing settings documentation for ${id}`,
      ).toContain(`\`${id}\``);
    }
  });

  it("links the packaged layout guide", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO, "package.json"), "utf8"));
    expect(pkg.files).toContain("docs/layouts.md");
    expect(README).toContain("](docs/layouts.md)");
  });
});
