import { afterEach, describe, expect, it, vi } from "vitest";
import { Value } from "typebox/value";
import { updateLayoutGuidance } from "../src/layout-hooks";
import {
  INTERACTIVE_BACKGROUND_DESCRIPTION,
  INTERACTIVE_LAYOUT_BACKGROUND_DESCRIPTION,
  InteractiveLayoutParams,
  InteractiveParams,
} from "../src/schemas";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

afterEach(() => {
  clearSessionScopes();
});

function toolsPi() {
  const tools = new Map<string, any>();
  return {
    tools,
    on: vi.fn(),
    getFlag: vi.fn(() => undefined),
    registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
    getActiveTools: vi.fn(() => [...tools.keys()]),
    setActiveTools: vi.fn(),
  };
}

describe("subagent_interactive background text", () => {
  it("keeps the classic text until a layout is active", () => {
    const pi = toolsPi();
    registerInteractiveSubagentTools(
      pi as any,
      createTestSessionScope({ pi } as any),
    );
    const tool = pi.tools.get("subagent_interactive");
    expect(tool.parameters).toBe(InteractiveParams);
    expect(tool.parameters.properties.background.description).toBe(
      INTERACTIVE_BACKGROUND_DESCRIPTION,
    );
  });

  it("switches with the layout and keeps an inactive tool inactive", () => {
    const pi = toolsPi();
    registerInteractiveSubagentTools(
      pi as any,
      createTestSessionScope({ pi } as any),
    );
    const execute = pi.tools.get("subagent_interactive").execute;
    pi.getActiveTools.mockReturnValue(["read"]);
    updateLayoutGuidance(pi, true);
    const tool = pi.tools.get("subagent_interactive");
    expect(tool.parameters).toBe(InteractiveLayoutParams);
    expect(tool.parameters.properties.background.description).toBe(
      INTERACTIVE_LAYOUT_BACKGROUND_DESCRIPTION,
    );
    // The same wrapped definition, only with the other parameter text.
    expect(tool.execute).toBe(execute);
    expect(pi.setActiveTools).toHaveBeenCalledWith(["read"]);
    const registrations = pi.registerTool.mock.calls.length;
    updateLayoutGuidance(pi, true);
    expect(pi.registerTool.mock.calls.length).toBe(registrations);
    updateLayoutGuidance(pi, false);
    expect(pi.tools.get("subagent_interactive").parameters).toBe(
      InteractiveParams,
    );
  });

  it("never switches a child session's tool", () => {
    const pi = toolsPi();
    registerInteractiveSubagentTools(
      pi as any,
      createTestSessionScope({ pi } as any),
      true,
    );
    updateLayoutGuidance(pi, true);
    expect(pi.tools.get("subagent_interactive").parameters).toBe(
      InteractiveParams,
    );
  });

  it("validates the same arguments under either text", () => {
    for (const value of [
      { task: "t" },
      { task: "t", background: true },
      { task: "t", background: false, includeContext: false, context: "x" },
      { task: "t", routingAliases: ["a"] },
      { task: "t", background: "yes" },
      { task: "t", unknown: 1 },
    ]) {
      expect(Value.Check(InteractiveLayoutParams, value)).toBe(
        Value.Check(InteractiveParams, value),
      );
    }
  });
});
