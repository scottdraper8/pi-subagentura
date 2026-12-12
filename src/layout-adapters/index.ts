/**
 * Layout adapter registry. Keyed by every `MuxName`, so adding a backend
 * fails to compile until it has a row (a `none` adapter at minimum).
 */

import type { LayoutAdapter } from "../layout-adapter-contract";
import type { MuxName } from "../multiplexer-contracts";
import { cmuxLayoutAdapter } from "./cmux";
import { herdrLayoutAdapter } from "./herdr";
import { herdrCoreLayoutAdapter } from "./herdr-core";
import { kittyLayoutAdapter } from "./kitty";
import { rexLayoutAdapter } from "./rex";
import { tmuxLayoutAdapter } from "./tmux";
import { weztermLayoutAdapter } from "./wezterm";
import { zellijLayoutAdapter } from "./zellij";

export const LAYOUT_ADAPTERS: Readonly<Record<MuxName, LayoutAdapter>> =
  Object.freeze({
    tmux: tmuxLayoutAdapter,
    zellij: zellijLayoutAdapter,
    herdr: herdrLayoutAdapter,
    "herdr-core": herdrCoreLayoutAdapter,
    rex: rexLayoutAdapter,
    wezterm: weztermLayoutAdapter,
    cmux: cmuxLayoutAdapter,
    kitty: kittyLayoutAdapter,
  });

export function layoutAdapterFor(mux: MuxName): LayoutAdapter {
  return LAYOUT_ADAPTERS[mux];
}
