import { expect } from "vitest";
import { createConnection, type Socket } from "node:net";
import {
  clientProof,
  ControlFrameDecoder,
  encodeParentFrame,
  newCommandKey,
  newCorrelationId,
  newNonce,
  parseChildMessage,
  POST_AUTH_MAX_FRAME_BYTES,
  verifyServerProof,
  type ChildToParentMessage,
  type HelloMessage,
  type ParentToChildMessage,
} from "../../src/control-channel-protocol";

/**
 * A parent-side test client built only from the protocol module's codec,
 * framing, and handshake proofs; it shares no code with the child endpoint.
 */
export class TestClient {
  readonly frames: ChildToParentMessage[] = [];
  readonly #decoder = new ControlFrameDecoder(POST_AUTH_MAX_FRAME_BYTES);
  #waiters: (() => void)[] = [];
  closed = false;

  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      for (const frame of this.#decoder.push(chunk).frames) {
        if (frame.kind !== "frame") throw new Error("malformed child frame");
        const parsed = parseChildMessage(frame.value);
        if (parsed.kind !== "message") throw new Error("invalid child frame");
        this.frames.push(parsed.message);
      }
      this.#wake();
    });
    socket.on("close", () => {
      this.closed = true;
      this.#wake();
    });
    socket.on("error", () => undefined);
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter();
  }

  async next<T extends ChildToParentMessage["type"]>(
    type: T,
    predicate: (
      message: Extract<ChildToParentMessage, { type: T }>,
    ) => boolean = () => true,
    timeoutMs = 2_000,
  ): Promise<Extract<ChildToParentMessage, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex(
        (frame) =>
          frame.type === type &&
          predicate(frame as Extract<ChildToParentMessage, { type: T }>),
      );
      if (index >= 0) {
        return this.frames.splice(index, 1)[0] as Extract<
          ChildToParentMessage,
          { type: T }
        >;
      }
      if (this.closed || Date.now() > deadline) {
        throw new Error(`no ${type} frame; saw ${JSON.stringify(this.frames)}`);
      }
      await new Promise<void>((resolveWait) => {
        this.#waiters.push(resolveWait);
        setTimeout(resolveWait, 25);
      });
    }
  }

  send(message: ParentToChildMessage): void {
    const encoded = encodeParentFrame(message, POST_AUTH_MAX_FRAME_BYTES);
    if (!encoded.ok) throw new Error(encoded.reason);
    this.socket.write(encoded.bytes);
  }

  writeRaw(bytes: string | Buffer): void {
    this.socket.write(bytes);
  }

  async waitClosed(timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error("socket stayed open");
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

export async function connectRaw(socketPath: string): Promise<TestClient> {
  const socket = createConnection({ path: socketPath });
  await new Promise<void>((resolveConnect, rejectConnect) => {
    socket.once("connect", resolveConnect);
    socket.once("error", rejectConnect);
  });
  return new TestClient(socket);
}

export async function connectClient(
  socketPath: string,
  key: Buffer,
  version = 1,
): Promise<{ client: TestClient; hello: HelloMessage }> {
  const client = await connectRaw(socketPath);
  const hello = await client.next("hello");
  const transcript = {
    instance: hello.instance,
    childId: hello.childId,
    childNonce: hello.nonce,
    parentNonce: newNonce(),
    version,
  };
  client.send({
    type: "auth",
    v: version,
    nonce: transcript.parentNonce,
    mac: clientProof(key, transcript),
  });
  if (version !== 1) return { client, hello };
  const welcome = await client.next("welcome");
  expect(
    verifyServerProof(key, transcript, welcome.maxFrame, welcome.mac),
  ).toBe(true);
  return { client, hello };
}

export function message(
  text: string,
  deliverAs: "steer" | "followUp" = "steer",
  key = newCommandKey(),
) {
  return {
    type: "cmd" as const,
    op: "message" as const,
    id: newCorrelationId(),
    key,
    text,
    deliverAs,
  };
}
