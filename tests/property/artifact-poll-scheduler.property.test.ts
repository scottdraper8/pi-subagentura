import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ArtifactPollScheduler,
  artifactPollScopeCovers,
  type ArtifactPollScope,
} from "../../src/artifact-poller";
import { propertyParameters } from "./property-options";

type Operation =
  | { readonly kind: "bell"; readonly ids: readonly string[]; delay: number }
  | { readonly kind: "interval" }
  | { readonly kind: "fire" }
  | { readonly kind: "finish" };

const operation: fc.Arbitrary<Operation> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("bell" as const),
      ids: fc.uniqueArray(fc.constantFrom("a", "b", "c"), {
        minLength: 1,
        maxLength: 3,
      }),
      delay: fc.constantFrom(0, 100),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "interval" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "fire" as const }) },
  { weight: 4, arbitrary: fc.constant({ kind: "finish" as const }) },
);

interface Run {
  readonly scope: ArtifactPollScope;
  readonly startedAt: number;
  finishedAt?: number;
  finish(): void;
}

interface Request {
  readonly kind: "bell" | "interval";
  readonly scope: ArtifactPollScope;
  readonly requestedAt: number;
  resolvedAt?: number;
}

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

/**
 * Model check for the owner poll scheduler: requests may arrive at any point
 * relative to timers and running ticks; the scheduler must never overlap
 * ticks, must cover every bell with a tick that started after it, and must
 * satisfy every interval request with an "all" tick.
 */
async function check(operations: readonly Operation[]): Promise<void> {
  let clock = 0;
  let running = 0;
  const runs: Run[] = [];
  const requests: Request[] = [];
  let timers: (() => void)[] = [];
  const scheduler = new ArtifactPollScheduler({
    run: (scope) => {
      running++;
      expect(running).toBe(1);
      if (scope !== "all") expect(scope.size).toBeGreaterThan(0);
      return new Promise<void>((resolve) => {
        const run: Run = {
          scope,
          startedAt: ++clock,
          finish: () => {
            running--;
            run.finishedAt = ++clock;
            resolve();
          },
        };
        runs.push(run);
      });
    },
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: () => {
      /* the fired callback is a no-op once its tick started */
    },
  });

  const track = (request: Request, promise: Promise<void>) => {
    requests.push(request);
    void promise.then(() => {
      request.resolvedAt = ++clock;
    });
  };
  const finishCurrent = () => runs.find((run) => !run.finishedAt)?.finish();
  const fireTimers = () => {
    const pending = timers;
    timers = [];
    for (const fire of pending) fire();
  };

  for (const op of operations) {
    switch (op.kind) {
      case "bell": {
        const scope = new Set(op.ids);
        const requestedAt = ++clock;
        track(
          { kind: "bell", scope, requestedAt },
          scheduler.request(scope, { delayMs: op.delay }),
        );
        break;
      }
      case "interval": {
        const requestedAt = ++clock;
        track(
          { kind: "interval", scope: "all", requestedAt },
          scheduler.request("all", { joinInFlight: true }),
        );
        break;
      }
      case "fire":
        fireTimers();
        break;
      case "finish":
        finishCurrent();
        break;
    }
    await settleMicrotasks();
  }
  // Drain: every queued or delayed tick eventually runs and settles.
  for (let guard = 0; guard < 100; guard++) {
    if (runs.every((run) => run.finishedAt) && timers.length === 0) break;
    fireTimers();
    finishCurrent();
    await settleMicrotasks();
  }

  expect(running).toBe(0);
  expect(runs.length).toBeLessThanOrEqual(requests.length);
  for (const request of requests) {
    expect(request.resolvedAt).toBeDefined();
    const covering = runs.filter(
      (run) =>
        run.finishedAt !== undefined &&
        run.finishedAt < request.resolvedAt! &&
        artifactPollScopeCovers(run.scope, request.scope),
    );
    if (request.kind === "bell") {
      // A bell is never satisfied by a tick that may have read the log
      // before the bell's bytes existed.
      expect(covering.some((run) => run.startedAt > request.requestedAt)).toBe(
        true,
      );
    } else {
      expect(covering.some((run) => run.scope === "all")).toBe(true);
    }
  }
}

describe("artifact poll scheduler model", () => {
  it("serializes ticks, covers every bell after it rang, and keeps the interval all", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(operation, { minLength: 1, maxLength: 40 }),
        (operations) => check(operations),
      ),
      propertyParameters(),
    );
  });
});
