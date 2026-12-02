#!/usr/bin/env node
// Auto-ownership probe for tests/kitty.integration.test.ts. The suite launches
// it inside a window of the disposable kitty, where kitty itself exports
// KITTY_WINDOW_ID and KITTY_LISTEN_ON, and reads the JSON it writes:
//
//   node --experimental-transform-types --no-warnings \
//     tests/helpers/kitty-ownership-probe.mjs <output.json> [window-id override]
//
// Other multiplexer markers are removed so the result reflects kitty alone.
// The optional override replaces KITTY_WINDOW_ID with a window this process
// does not run in, which must not be accepted as owned.
import { renameSync, writeFileSync } from "node:fs";
import { register } from "node:module";

register("./kitty-ts-hooks.mjs", import.meta.url);

const [output, override] = process.argv.slice(2);
if (!output) {
  process.stderr.write("usage: kitty-ownership-probe.mjs <output> [window]\n");
  process.exit(2);
}
const env = { ...process.env };
for (const key of Object.keys(env))
  if (
    /^(TMUX|TMUX_PANE|ZELLIJ.*|HERDR_.*|HC_TERMINAL_.*|WEZTERM_.*|CMUX_.*|REX_.*|TERM_PROGRAM)$/.test(
      key,
    )
  )
    delete env[key];
if (override) env.KITTY_WINDOW_ID = override;

let result;
try {
  const { resolveCurrentMuxContext, resolveCurrentMuxContextAsync } =
    await import(
      new URL("../../src/multiplexer-current-context.ts", import.meta.url).href
    );
  result = {
    ok: true,
    markers: {
      KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
      KITTY_LISTEN_ON: process.env.KITTY_LISTEN_ON,
    },
    sync: resolveCurrentMuxContext(env),
    async: await resolveCurrentMuxContextAsync(env),
  };
} catch (error) {
  result = { ok: false, error: String(error?.stack ?? error) };
}
const temporary = `${output}.${process.pid}.tmp`;
writeFileSync(temporary, JSON.stringify(result));
renameSync(temporary, output);
