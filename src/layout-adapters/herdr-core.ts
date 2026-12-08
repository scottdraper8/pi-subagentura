/**
 * Herdr Core runs independent terminals with no shared layout.
 */

import { createNoneLayoutAdapter } from "./none";

export const herdrCoreLayoutAdapter = createNoneLayoutAdapter("herdr-core");
