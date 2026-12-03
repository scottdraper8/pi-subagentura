/**
 * Channel-first parent input. Every ControlCommandResult the client can
 * return maps to one delivery outcome, and only `not_sent` (no frame written)
 * may type into the pane. The client is replaced by its result contract here;
 * tests/interactive-delivery.integration.test.ts drives the real endpoint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ControlChannelUnavailableReason,
  ControlCommandResult,
  ControlStateResult,
} from "../src/control-channel-client";
import {
  COMMAND_LEDGER_TTL_MS,
  newCommandKey,
} from "../src/control-channel-protocol";
import {
  abortInteractiveTurn,
  deliverInteractiveInput,
  MAX_RECENT_CONTROL_COMMANDS,
  readInteractiveLiveStatus,
  recentInteractiveControlCommands,
  type InteractiveInputMode,
} from "../src/interactive-delivery";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { CONTROL_CHANNEL_ENV } from "../src/settings";
import { createTestSessionScope } from "./session-scope-fixture";

const client = vi.hoisted(() => ({
  send: vi.fn(),
  query: vi.fn(),
  snapshot: vi.fn(),
}));

vi.mock("../src/control-channel-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/control-channel-client")>();
  return {
    ...actual,
    sendControlCommand: client.send,
    queryControlChannelState: client.query,
    controlChannelSnapshot: client.snapshot,
  };
});

const INSTANCE = "0123456789abcdef";
const OTHER_INSTANCE = "fedcba9876543210";
const UNAVAILABLE: readonly ControlChannelUnavailableReason[] = [
  "disabled",
  "unsupported_platform",
  "no_key",
  "no_descriptor",
  "descriptor_invalid",
  "connect_failed",
  "auth_failed",
  "version_mismatch",
  "endpoint_saturated",
];

let scope: SessionScope;
let state: InteractiveSubagentState;
const sendToPane = vi.fn();

function registeredState(): InteractiveSubagentState {
  const value = {
    id: "abc12345def67890",
    name: "child",
    task: "t",
    paneId: "%7",
    status: "running",
    artifactDir: "/nonexistent/artifacts/abc12345def67890",
    sessionOwner: sessionOwner(scope),
  } as InteractiveSubagentState;
  scope.interactiveStates.set(value.id, value);
  return value;
}

function deliver(
  mode: InteractiveInputMode = "auto",
  text = "hello",
  key = newCommandKey(),
) {
  return deliverInteractiveInput(state, { text, mode, key }, { sendToPane });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionScopes();
  scope = createTestSessionScope();
  state = registeredState();
  client.snapshot.mockReturnValue({ connected: false });
});

afterEach(() => {
  clearSessionScopes();
});

describe("deliverInteractiveInput fallback matrix", () => {
  it.each(UNAVAILABLE)(
    "types into the pane only when the channel wrote nothing (%s)",
    async (reason) => {
      client.send.mockResolvedValue({ status: "not_sent", reason });

      const outcome = await deliver("steer");

      expect(outcome).toEqual({
        outcome: "delivered",
        delivery: "mux",
        fallbackReason: reason,
      });
      expect(sendToPane).toHaveBeenCalledExactlyOnceWith(state, "hello");
    },
  );

  it.each(UNAVAILABLE)(
    "never types a follow_up message (%s)",
    async (reason) => {
      client.send.mockResolvedValue({ status: "not_sent", reason });

      await expect(deliver("follow_up")).resolves.toEqual({
        outcome: "channel_required",
        reason,
      });
      expect(sendToPane).not.toHaveBeenCalled();
    },
  );

  it.each<[ControlCommandResult, unknown]>([
    [
      { status: "refused", reason: "cancelled" },
      { outcome: "refused", reason: "cancelled" },
    ],
    [
      { status: "refused", reason: "closed" },
      { outcome: "refused", reason: "closed" },
    ],
    [
      { status: "refused", reason: "not_live" },
      { outcome: "refused", reason: "not_live" },
    ],
    [
      { status: "rejected", reason: "too_large" },
      { outcome: "rejected", reason: "too_large" },
    ],
    [
      { status: "rejected", reason: "invalid" },
      { outcome: "rejected", reason: "invalid" },
    ],
    [
      {
        status: "acked",
        ack: "accepted",
        startedTurn: true,
        instanceId: INSTANCE,
        latencyMs: 3,
      },
      {
        outcome: "delivered",
        delivery: "channel",
        ack: "accepted",
        startedTurn: true,
        instanceId: INSTANCE,
      },
    ],
    [
      {
        status: "acked",
        ack: "duplicate",
        startedTurn: false,
        instanceId: INSTANCE,
        latencyMs: 3,
      },
      {
        outcome: "delivered",
        delivery: "channel",
        ack: "duplicate",
        startedTurn: false,
        instanceId: INSTANCE,
      },
    ],
    [
      {
        status: "acked",
        ack: "deferred",
        instanceId: INSTANCE,
        latencyMs: 3,
      },
      {
        outcome: "delivered",
        delivery: "channel",
        ack: "deferred",
        instanceId: INSTANCE,
      },
    ],
    [
      { status: "nacked", code: "not_ready", instanceId: INSTANCE },
      {
        outcome: "nacked",
        delivery: "channel",
        code: "not_ready",
        instanceId: INSTANCE,
      },
    ],
    [
      { status: "nacked", code: "aborted", instanceId: INSTANCE },
      {
        outcome: "nacked",
        delivery: "channel",
        code: "aborted",
        instanceId: INSTANCE,
      },
    ],
    ...(
      [
        "timeout",
        "disconnected",
        "instance_changed",
        "child_unconfirmed",
      ] as const
    ).map((reason): [ControlCommandResult, unknown] => [
      { status: "unconfirmed", reason, instanceId: INSTANCE },
      {
        outcome: "unconfirmed",
        delivery: "channel",
        reason,
        instanceId: INSTANCE,
      },
    ]),
  ])("never falls back after %j", async (result, expected) => {
    client.send.mockResolvedValue(result);

    for (const mode of ["auto", "steer", "follow_up"] as const) {
      await expect(deliver(mode)).resolves.toEqual(expected);
    }
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("treats a throwing channel as possibly written", async () => {
    client.send.mockRejectedValue(new Error("boom"));

    await expect(deliver()).resolves.toEqual({
      outcome: "unconfirmed",
      delivery: "channel",
      reason: "error",
    });
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not type into a pane cancelled while the channel tried", async () => {
    client.send.mockImplementation(async () => {
      state.status = "cancelled";
      return { status: "not_sent", reason: "no_descriptor" };
    });

    await expect(deliver()).resolves.toEqual({
      outcome: "refused",
      reason: "cancelled",
    });
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not type into a pane whose child exited while the channel tried", async () => {
    client.send.mockImplementation(async () => {
      state.status = "exited";
      return { status: "not_sent", reason: "connect_failed" };
    });

    await expect(deliver()).resolves.toEqual({
      outcome: "refused",
      reason: "not_live",
    });
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("does not type into a pane removed while the channel tried", async () => {
    client.send.mockImplementation(async () => {
      scope.interactiveStates.delete(state.id);
      return { status: "not_sent", reason: "connect_failed" };
    });

    await expect(deliver()).resolves.toEqual({
      outcome: "refused",
      reason: "not_live",
    });
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("reports a failed multiplexer fallback", async () => {
    client.send.mockResolvedValue({ status: "not_sent", reason: "no_key" });
    sendToPane.mockImplementationOnce(() => {
      throw new Error("pane gone");
    });

    await expect(deliver()).resolves.toEqual({
      outcome: "mux_failed",
      delivery: "mux",
      fallbackReason: "no_key",
      error: "pane gone",
    });
  });
});

describe("deliverInteractiveInput framing", () => {
  it.each([
    ["auto", "steer"],
    ["steer", "steer"],
    ["follow_up", "followUp"],
  ] as const)(
    "sends %s as deliverAs %s with the caller's key",
    async (mode, deliverAs) => {
      client.send.mockResolvedValue({
        status: "acked",
        ack: "accepted",
        instanceId: INSTANCE,
        latencyMs: 1,
      });
      const key = newCommandKey();

      await deliver(mode, "text", key);

      expect(client.send).toHaveBeenCalledExactlyOnceWith(
        state,
        { op: "message", key, text: "text", deliverAs },
        undefined,
      );
    },
  );

  it("makes only the channel frame's text well-formed", async () => {
    client.send.mockResolvedValue({ status: "not_sent", reason: "no_key" });

    await deliver("auto", "a\uD800b");

    expect(client.send.mock.calls[0]?.[1]).toMatchObject({ text: "a\uFFFDb" });
    // The multiplexer types the caller's text exactly as before the channel.
    expect(sendToPane).toHaveBeenCalledWith(state, "a\uD800b");
  });

  it("rejects blank text before contacting the child", async () => {
    await expect(deliver("auto", " \n\t ")).resolves.toEqual({
      outcome: "rejected",
      reason: "empty",
    });
    expect(client.send).not.toHaveBeenCalled();
    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe("abortInteractiveTurn", () => {
  it.each<[ControlCommandResult, unknown]>([
    [
      { status: "acked", ack: "accepted", instanceId: INSTANCE, latencyMs: 1 },
      { outcome: "aborted", instanceId: INSTANCE },
    ],
    [
      { status: "acked", ack: "duplicate", instanceId: INSTANCE, latencyMs: 1 },
      { outcome: "aborted", instanceId: INSTANCE },
    ],
    [
      { status: "nacked", code: "precondition_failed", instanceId: INSTANCE },
      { outcome: "nacked", code: "precondition_failed", instanceId: INSTANCE },
    ],
    [
      { status: "unconfirmed", reason: "timeout", instanceId: INSTANCE },
      { outcome: "unconfirmed", reason: "timeout", instanceId: INSTANCE },
    ],
    [
      { status: "not_sent", reason: "disabled" },
      { outcome: "channel_required", reason: "disabled" },
    ],
    [
      { status: "refused", reason: "cancelled" },
      { outcome: "refused", reason: "cancelled" },
    ],
    [
      { status: "rejected", reason: "invalid" },
      { outcome: "rejected", reason: "invalid" },
    ],
  ])("maps %j without any keystrokes", async (result, expected) => {
    client.send.mockResolvedValue(result);
    const key = newCommandKey();

    await expect(
      abortInteractiveTurn(state, { key, ifTurnId: "turn-1" }, { sendToPane }),
    ).resolves.toEqual(expected);
    expect(client.send).toHaveBeenCalledWith(
      state,
      { op: "abort", key, ifTurnId: "turn-1" },
      undefined,
    );
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("omits ifTurnId when the caller has none", async () => {
    client.send.mockResolvedValue({ status: "not_sent", reason: "no_key" });
    const key = newCommandKey();

    await abortInteractiveTurn(state, { key });

    expect(client.send.mock.calls[0]?.[1]).toEqual({ op: "abort", key });
  });
});

describe("recent channel commands and live status", () => {
  it("records only commands whose frame may have reached the child", async () => {
    const written: ControlCommandResult[] = [
      { status: "acked", ack: "accepted", instanceId: INSTANCE, latencyMs: 1 },
      { status: "nacked", code: "not_ready", instanceId: INSTANCE },
      { status: "unconfirmed", reason: "timeout", instanceId: INSTANCE },
    ];
    const unwritten: ControlCommandResult[] = [
      { status: "not_sent", reason: "no_key" },
      { status: "refused", reason: "not_live" },
      { status: "rejected", reason: "invalid" },
    ];
    for (const result of [...unwritten, ...written]) {
      client.send.mockResolvedValueOnce(result);
      await deliver("follow_up");
    }

    expect(
      recentInteractiveControlCommands(state).map((entry) => entry.sent),
    ).toEqual(["accepted", "nacked", "unconfirmed"]);
  });

  it("keeps a bounded window and one entry per key", async () => {
    client.send.mockResolvedValue({
      status: "acked",
      ack: "accepted",
      instanceId: INSTANCE,
      latencyMs: 1,
    });
    const keys = Array.from({ length: MAX_RECENT_CONTROL_COMMANDS + 2 }, () =>
      newCommandKey(),
    );
    for (const key of keys) await deliver("auto", "x", key);
    await deliver("auto", "x", keys.at(-1));

    const recent = recentInteractiveControlCommands(state);
    expect(recent).toHaveLength(MAX_RECENT_CONTROL_COMMANDS);
    expect(recent.map((entry) => entry.key)).toEqual(
      keys.slice(-MAX_RECENT_CONTROL_COMMANDS),
    );
  });

  it("forgets commands older than the child's ledger TTL", async () => {
    client.send.mockResolvedValue({
      status: "acked",
      ack: "accepted",
      instanceId: INSTANCE,
      latencyMs: 1,
    });
    const sentAt = 1_000_000;
    await deliverInteractiveInput(
      state,
      { text: "old", mode: "auto", key: newCommandKey() },
      { sendToPane, now: () => sentAt },
    );
    const expired = sentAt + COMMAND_LEDGER_TTL_MS;

    expect(recentInteractiveControlCommands(state, expired - 1)).toHaveLength(
      1,
    );
    expect(recentInteractiveControlCommands(state, expired)).toEqual([]);
    await expect(
      readInteractiveLiveStatus(state, { now: () => expired }),
    ).resolves.toMatchObject({ recentCommands: [] });
    expect(client.query).not.toHaveBeenCalled();
  });

  it("does not ask an unconnected child with nothing to confirm", async () => {
    client.snapshot.mockReturnValue({
      connected: false,
      lastFailure: "no_key",
    });

    await expect(readInteractiveLiveStatus(state)).resolves.toEqual({
      channel: { connected: false, lastFailure: "no_key" },
      recentCommands: [],
    });
    expect(client.query).not.toHaveBeenCalled();
  });

  it("confirms recent commands against the instance that received them", async () => {
    const keys = [newCommandKey(), newCommandKey(), newCommandKey()];
    client.send
      .mockResolvedValueOnce({
        status: "acked",
        ack: "deferred",
        instanceId: INSTANCE,
        latencyMs: 1,
      })
      .mockResolvedValueOnce({
        status: "unconfirmed",
        reason: "disconnected",
        instanceId: OTHER_INSTANCE,
      })
      .mockResolvedValueOnce({
        status: "unconfirmed",
        reason: "timeout",
        instanceId: INSTANCE,
      });
    await deliver("follow_up", "a", keys[0]);
    await deliver("auto", "b", keys[1]);
    await abortInteractiveTurn(state, { key: keys[2]! });
    client.snapshot.mockReturnValue({ connected: true, instanceId: INSTANCE });
    client.query.mockResolvedValue({
      status: "ok",
      instanceId: INSTANCE,
      reply: {
        type: "state",
        id: "state-id-1",
        isIdle: false,
        hasPendingMessages: true,
        compacting: false,
        activeTurnId: "turn-9",
        eventsSize: 10,
        commands: [
          { key: keys[0], state: "handed_off", startedTurn: true },
          { key: keys[1], state: "handed_off", startedTurn: false },
          { key: keys[2], state: "failed", code: "precondition_failed" },
        ],
      },
    } satisfies ControlStateResult);

    const live = await readInteractiveLiveStatus(state);

    expect(client.query).toHaveBeenCalledWith(state, { keys }, undefined);
    expect(live).toMatchObject({
      channel: { connected: true, instanceId: INSTANCE },
      session: {
        sessionLive: true,
        isIdle: false,
        hasPendingMessages: true,
        compacting: false,
        activeTurnId: "turn-9",
      },
      recentCommands: [
        {
          key: keys[0],
          op: "message",
          mode: "follow_up",
          sent: "deferred",
          outcome: "handed_off",
          startedTurn: true,
        },
        // Another instance's ledger cannot confirm this command.
        { key: keys[1], sent: "unconfirmed", outcome: "other_instance" },
        {
          key: keys[2],
          op: "abort",
          sent: "unconfirmed",
          outcome: "failed",
          code: "precondition_failed",
        },
      ],
    });
    expect(live).not.toHaveProperty("unavailable");
  });

  it("reports why the child could not be asked", async () => {
    client.send.mockResolvedValue({
      status: "unconfirmed",
      reason: "timeout",
      instanceId: INSTANCE,
    });
    await deliver();
    client.query.mockResolvedValue({
      status: "unavailable",
      reason: "connect_failed",
    });

    const live = await readInteractiveLiveStatus(state);

    expect(live?.unavailable).toBe("connect_failed");
    expect(live?.session).toBeUndefined();
    expect(live?.recentCommands).toMatchObject([{ outcome: "not_checked" }]);
  });

  it("has no live view while the owner disables the channel", async () => {
    client.send.mockResolvedValue({
      status: "unconfirmed",
      reason: "timeout",
      instanceId: INSTANCE,
    });
    await deliver();
    client.snapshot.mockReturnValue({ connected: true, instanceId: INSTANCE });
    vi.stubEnv(CONTROL_CHANNEL_ENV, "0");

    try {
      await expect(readInteractiveLiveStatus(state)).resolves.toBeUndefined();
      await expect(
        readInteractiveLiveStatus(state, { client: { enabled: true } }),
      ).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it("never asks a cancelled child", async () => {
    client.snapshot.mockReturnValue({ connected: true, instanceId: INSTANCE });
    state.status = "cancelled";

    await readInteractiveLiveStatus(state);

    expect(client.query).not.toHaveBeenCalled();
  });
});
