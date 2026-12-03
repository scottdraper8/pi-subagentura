/**
 * Turn and completion-policy bookkeeping after a channel send. A follow-up
 * that starts a new turn resets the child to independent `each` delivery, but
 * a prior turn the parent has not polled yet must keep the policy and group
 * it ran with. Delivery outcomes come from deliverInteractiveInput's contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InteractiveDeliveryOutcome } from "../src/interactive-delivery";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(),
  abort: vi.fn(),
  poll: vi.fn(),
  persist: vi.fn(),
  live: vi.fn(),
}));

vi.mock("../src/interactive-delivery", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-delivery")>();
  return {
    ...actual,
    deliverInteractiveInput: mocks.deliver,
    abortInteractiveTurn: mocks.abort,
    readInteractiveLiveStatus: mocks.live,
  };
});

vi.mock("../src/interactive-tmux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-tmux")>();
  return { ...actual, pruneDeadInteractiveSubagents: vi.fn() };
});

vi.mock("../src/artifact-poller", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/artifact-poller")>();
  return {
    ...actual,
    requestArtifactPoll: mocks.poll,
    updateRunningSubagentFooter: vi.fn(),
  };
});

vi.mock("../src/artifact", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/artifact")>();
  return { ...actual, updateInteractiveState: mocks.persist };
});

import registerExtension from "../src/subagent";
import { resolveDeferredFollowupResets } from "../src/tools/interactive";
import type {
  InteractiveLiveStatus,
  LiveCommandStatus,
} from "../src/interactive-delivery";

const ID = "abc12345def67890";
const INSTANCE = "0123456789abcdef";
let scope: SessionScope;
let send: (params: Record<string, unknown>) => Promise<{
  content: Array<{ text: string }>;
  details: Record<string, unknown>;
}>;
let status: () => Promise<unknown>;

function groupedChild(
  status: InteractiveSubagentState["status"],
): InteractiveSubagentState {
  const state = {
    id: ID,
    name: "child",
    task: "t",
    startedAt: 0,
    paneId: "%9",
    status,
    artifactDir: "/nonexistent/artifacts/abc12345def67890",
    completionPolicy: "group",
    completionGroupId: "group-1",
    sessionOwner: sessionOwner(scope),
  } as InteractiveSubagentState;
  scope.interactiveStates.set(ID, state);
  return state;
}

function channel(
  extra: Partial<Extract<InteractiveDeliveryOutcome, { delivery: "channel" }>>,
): InteractiveDeliveryOutcome {
  return {
    outcome: "delivered",
    delivery: "channel",
    ack: "accepted",
    instanceId: INSTANCE,
    ...extra,
  } as InteractiveDeliveryOutcome;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Unused once-values must not leak into the next case.
  for (const mock of Object.values(mocks)) mock.mockReset();
  const api = {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn().mockReturnValue(false),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    on: vi.fn(),
  };
  registerExtension(api as never);
  scope = getSessionScopes().find((entry) => entry.pi === (api as never))!;
  scope.lifecycle = "started";
  scope.sessionManager = { getSessionId: () => "bookkeeping-parent" };
  const tool = api.registerTool.mock.calls.find(
    ([definition]) => definition.name === "send_interactive_subagent_message",
  )![0];
  send = (params) => tool.execute("call-1", { id: ID, ...params });
  const statusTool = api.registerTool.mock.calls.find(
    ([definition]) => definition.name === "get_interactive_subagent_status",
  )![0];
  status = () =>
    statusTool.execute("call-2", { jobId: ID }, undefined, undefined, {
      ui: {},
    });
});

afterEach(() => {
  clearSessionScopes();
});

describe("follow-up bookkeeping after a channel send", () => {
  it("polls the prior turn under its group before resetting a child the parent saw running", async () => {
    const state = groupedChild("running");
    mocks.deliver.mockResolvedValue(channel({ startedTurn: true }));
    const seenDuringPoll: unknown[] = [];
    mocks.poll.mockImplementation(async () => {
      seenDuringPoll.push([state.completionPolicy, state.completionGroupId]);
    });

    await send({ message: "next" });

    expect(mocks.poll).toHaveBeenCalledExactlyOnceWith(state.sessionOwner, [
      ID,
    ]);
    expect(seenDuringPoll).toEqual([["group", "group-1"]]);
    expect(state.completionPolicy).toBe("each");
    expect(state.completionGroupId).toBeUndefined();
  });

  it("still resets after a failed poll", async () => {
    const state = groupedChild("running");
    mocks.deliver.mockResolvedValue(channel({ startedTurn: true }));
    mocks.poll.mockRejectedValue(new Error("poll failed"));

    await send({ message: "next" });

    expect(state.completionPolicy).toBe("each");
  });

  it("resets an idle child at once when the message started a turn", async () => {
    const state = groupedChild("idle");
    mocks.deliver.mockResolvedValue(channel({ startedTurn: true }));

    await send({ message: "next" });

    expect(mocks.poll).not.toHaveBeenCalled();
    expect(state.completionPolicy).toBe("each");
    expect(state.completionGroupId).toBeUndefined();
  });

  it("keeps the policy when the parent saw idle but the message steered a running turn", async () => {
    const state = groupedChild("idle");
    mocks.deliver.mockResolvedValue(channel({ startedTurn: false }));

    await send({ message: "steer" });

    expect(mocks.poll).not.toHaveBeenCalled();
    expect(state.completionPolicy).toBe("group");
    expect(state.completionGroupId).toBe("group-1");
  });

  it("keeps the policy of a running child whose message was deferred", async () => {
    const state = groupedChild("running");
    mocks.deliver.mockResolvedValue(channel({ ack: "deferred" }));

    await send({ message: "later" });

    expect(mocks.poll).not.toHaveBeenCalled();
    expect(state.completionPolicy).toBe("group");
  });

  it.each([
    ["idle", "each", undefined],
    ["running", "group", "group-1"],
  ] as const)(
    "prepares an unconfirmed send to a %s child as if it may run",
    async (status, policy, group) => {
      const state = groupedChild(status);
      mocks.deliver.mockResolvedValue({
        outcome: "unconfirmed",
        delivery: "channel",
        reason: "timeout",
        instanceId: INSTANCE,
      } satisfies InteractiveDeliveryOutcome);

      const result = await send({ message: "maybe" });

      expect(result.details.status).toBe("unconfirmed");
      expect(mocks.poll).not.toHaveBeenCalled();
      expect(state.completionPolicy).toBe(policy);
      expect(state.completionGroupId).toBe(group);
    },
  );
});

describe("deferred follow-up reset", () => {
  function liveWith(
    key: string,
    command: Pick<LiveCommandStatus, "outcome" | "startedTurn">,
  ): InteractiveLiveStatus {
    return {
      channel: { connected: true, instanceId: INSTANCE },
      recentCommands: [
        {
          key,
          op: "message",
          mode: "auto",
          sentAt: 1,
          sent: "deferred",
          ...command,
        },
      ],
    };
  }

  async function deferredSend(): Promise<string> {
    mocks.deliver.mockResolvedValue(channel({ ack: "deferred" }));
    const result = await send({ message: "later" });
    return String(result.details.commandKey);
  }

  it("resets after a status call sees the queued message start a turn, polling the prior turn first", async () => {
    const state = groupedChild("running");
    const key = await deferredSend();
    const seenDuringPoll: unknown[] = [];
    mocks.poll.mockImplementation(async () => {
      seenDuringPoll.push([state.completionPolicy, state.completionGroupId]);
    });

    mocks.live.mockResolvedValue(liveWith(key, { outcome: "pending" }));
    await status();
    expect(state.completionPolicy).toBe("group");
    expect(mocks.poll).not.toHaveBeenCalled();

    mocks.live.mockResolvedValue(
      liveWith(key, { outcome: "handed_off", startedTurn: true }),
    );
    await status();
    expect(mocks.poll).toHaveBeenCalledExactlyOnceWith(state.sessionOwner, [
      ID,
    ]);
    expect(seenDuringPoll).toEqual([["group", "group-1"]]);
    expect(state.completionPolicy).toBe("each");
    expect(state.completionGroupId).toBeUndefined();

    // Applied once: a later read of the same outcome changes nothing.
    await status();
    expect(mocks.poll).toHaveBeenCalledTimes(1);
  });

  it("keeps the policy when the queued message steered a running turn", async () => {
    const state = groupedChild("running");
    const key = await deferredSend();

    mocks.live.mockResolvedValue(
      liveWith(key, { outcome: "handed_off", startedTurn: false }),
    );
    await status();
    mocks.live.mockResolvedValue(
      liveWith(key, { outcome: "handed_off", startedTurn: true }),
    );
    await status();

    expect(mocks.poll).not.toHaveBeenCalled();
    expect(state.completionPolicy).toBe("group");
  });

  it("drops a key that left the recent window without an outcome", async () => {
    const state = groupedChild("running");
    const key = await deferredSend();

    mocks.live.mockResolvedValue({
      channel: { connected: true },
      recentCommands: [],
    });
    await status();
    mocks.live.mockResolvedValue(
      liveWith(key, { outcome: "handed_off", startedTurn: true }),
    );
    await status();

    expect(state.completionPolicy).toBe("group");
  });

  it("resolves on the maintenance tick without a status call", async () => {
    const state = groupedChild("running");
    const key = await deferredSend();
    mocks.live.mockResolvedValue(
      liveWith(key, { outcome: "handed_off", startedTurn: true }),
    );

    await resolveDeferredFollowupResets(state.sessionOwner!);

    expect(mocks.live).toHaveBeenCalledExactlyOnceWith(state);
    expect(mocks.poll).toHaveBeenCalledOnce();
    expect(state.completionPolicy).toBe("each");
  });

  it("does not wait on a deferred message to a child the parent saw idle", async () => {
    const state = groupedChild("idle");
    await deferredSend();

    await resolveDeferredFollowupResets(state.sessionOwner!);

    expect(state.completionPolicy).toBe("each");
    expect(mocks.live).not.toHaveBeenCalled();
  });
});

describe("unconfirmed result advice", () => {
  it.each([
    ["message", { message: "maybe" }],
    ["abort", { abort: true, ifTurnId: "turn-1" }],
  ] as const)(
    "points a %s at its recorded key only when one was recorded",
    async (_kind, params) => {
      groupedChild("running");
      const recorded = {
        outcome: "unconfirmed",
        delivery: "channel",
        reason: "timeout",
        instanceId: INSTANCE,
      } as const;
      const unrecorded = {
        outcome: "unconfirmed",
        delivery: "channel",
        reason: "error",
      } as const;
      mocks.deliver.mockResolvedValueOnce(recorded);
      mocks.abort.mockResolvedValueOnce(recorded);
      const withKey = await send(params);
      mocks.deliver.mockResolvedValueOnce(unrecorded);
      mocks.abort.mockResolvedValueOnce(unrecorded);
      const withoutKey = await send(params);

      expect(withKey.content[0]!.text).toContain(
        `live.recentCommands key ${String(withKey.details.commandKey)}`,
      );
      expect(withoutKey.details.status).toBe("unconfirmed");
      expect(withoutKey.content[0]!.text).not.toContain("recentCommands");
      expect(withoutKey.content[0]!.text).toContain(
        "read the child's artifact",
      );
    },
  );
});

describe("policy persistence warning", () => {
  it.each([
    [
      "a delivered",
      { outcome: "delivered", delivery: "mux", fallbackReason: "no_key" },
      "The message was sent, but",
    ],
    [
      "an unconfirmed",
      {
        outcome: "unconfirmed",
        delivery: "channel",
        reason: "timeout",
        instanceId: INSTANCE,
      },
      "The message may have been delivered, but",
    ],
  ] as const)(
    "words the warning for %s send",
    async (_kind, outcome, wording) => {
      const state = groupedChild("idle");
      state.parentSessionId = "bookkeeping-parent";
      state.cwd = "/nonexistent/bookkeeping";
      mocks.deliver.mockResolvedValue(outcome);
      mocks.persist.mockImplementationOnce(() => {
        throw new Error("read-only state file");
      });

      const result = await send({ message: "next" });

      expect(result.details.persistenceWarning).toContain(wording);
      expect(result.content[0]!.text).toContain(wording);
    },
  );
});
