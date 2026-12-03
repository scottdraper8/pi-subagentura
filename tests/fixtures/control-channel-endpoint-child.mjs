// A child process that opens a control channel endpoint the way a child Pi
// does. Its open stdin stands in for Pi keeping the process alive; once the
// test closes stdin, only the endpoint's own handles remain, and the process
// must exit as soon as no handshake or command is outstanding. Pi loads
// extensions with jiti, so this does too.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const [jitiLoader, repoRoot, artifactDir, runtimeDir, bootstrap, confirmMs] =
  process.argv.slice(2);
const { createJiti } = await import(pathToFileURL(jitiLoader).href);
const jiti = createJiti(import.meta.url);
process.env.ARTIFACT_DIR = artifactDir;
process.env.PI_SUBAGENTURA_ARTIFACT_BOOTSTRAP = bootstrap;
const ownershipModule = await jiti.import(
  join(repoRoot, "src/child-artifact-ownership.ts"),
);
const endpoint = await jiti.import(
  join(repoRoot, "src/control-channel-endpoint.ts"),
);
const ownership = ownershipModule.acquireRuntimeChildArtifactOwnership();
const handlers = new Map();
const pi = {
  on: (name, handler) =>
    handlers.set(name, [...(handlers.get(name) ?? []), handler]),
  // Never confirmed: a message stays outstanding until the timeout.
  sendUserMessage: () => {},
};
const ctx = {
  isIdle: () => true,
  hasPendingMessages: () => false,
  abort: () => {},
};
const result = await endpoint.registerChildControlEndpoint(
  pi,
  ownership,
  { id: 1, generation: 1, lifecycle: "started" },
  { runtimeDir, confirmTimeoutMs: Number(confirmMs) },
);
for (const handler of handlers.get("session_start") ?? []) {
  handler({ type: "session_start", reason: "startup" }, ctx);
}
process.stdin.resume();
process.stdout.write(`${JSON.stringify(result)}\n`);
