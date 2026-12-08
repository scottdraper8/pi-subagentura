/**
 * Layout adapter for backends without layout support: no capabilities, so
 * the engine falls back to unmanaged pane creation and never issues ops.
 */

import { NO_LAYOUT_CAPABILITIES } from "../layout-core";
import { refuseAll, type LayoutAdapter } from "../layout-adapter-contract";
import type { MuxName } from "../multiplexer-contracts";

export function createNoneLayoutAdapter(mux: MuxName): LayoutAdapter {
  return Object.freeze({
    mux,
    capabilities: async () => NO_LAYOUT_CAPABILITIES,
    validateNativeHint: () => false,
    snapshot: async () => ({ ok: false, reason: "unsupported" }) as const,
    observe: async () => ({ ok: false, reason: "unsupported" }) as const,
    apply: async ({ ops }) => ({ outcomes: refuseAll(ops, "unsupported") }),
    restoreSync: () => ({ ok: false, reason: "unsupported" }) as const,
  } satisfies LayoutAdapter);
}
