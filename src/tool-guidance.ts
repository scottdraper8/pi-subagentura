import { Container, Text } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { debugLog } from "./helpers";
import { withOperationTelemetry } from "./telemetry-operations";

export const TOOL_DEFAULT_GUIDANCE =
  "Treat documented defaults as reasonable defaults. Override them only when the user explicitly asks.";

export function registerToolWithDefaultGuidance<
  TParams extends TSchema,
  TDetails = unknown,
  TState = unknown,
>(
  pi: ExtensionAPI,
  tool: ToolDefinition<TParams, TDetails, TState>,
  onRegistered?: (
    registered: ToolDefinition<TParams, TDetails, TState>,
  ) => void,
): void {
  const executeWithTelemetry = withOperationTelemetry(
    pi,
    "tool",
    tool.name,
    tool.execute,
    2,
  );
  const registered: ToolDefinition<TParams, TDetails, TState> = {
    ...tool,
    description: `${tool.description}\n${TOOL_DEFAULT_GUIDANCE}`,
    execute(toolCallId, args, signal, onUpdate, ctx) {
      debugLog("info", "extension_tool_call", { toolName: tool.name, args });
      return executeWithTelemetry(toolCallId, args, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const summary =
        tool.renderCall?.(args, theme, context) ??
        new Text(theme.fg("toolTitle", theme.bold(tool.label)), 0, 0);
      if (!context?.expanded) return summary;

      let parameters: string;
      try {
        parameters = JSON.stringify(args, null, 2) ?? "{}";
      } catch {
        parameters = "[parameters unavailable]";
      }

      const component = new Container();
      component.addChild(summary);
      component.addChild(new Text(theme.fg("muted", "Parameters:"), 0, 0));
      component.addChild(new Text(theme.fg("toolOutput", parameters), 0, 0));
      return component;
    },
  };
  pi.registerTool(registered);
  let definitions = registeredDefinitions.get(pi);
  if (definitions === undefined) {
    definitions = new Map();
    registeredDefinitions.set(pi, definitions);
  }
  definitions.set(tool.name, registered as ToolDefinition<any, any, any>);
}

const registeredDefinitions = new WeakMap<
  ExtensionAPI,
  Map<string, ToolDefinition<any, any, any>>
>();

/**
 * The definition last registered for `name` on `pi`, wrappers included, so
 * a caller can re-register it with different parameter text.
 */
export function registeredToolDefinition(
  pi: ExtensionAPI,
  name: string,
): ToolDefinition<any, any, any> | undefined {
  return registeredDefinitions.get(pi)?.get(name);
}
