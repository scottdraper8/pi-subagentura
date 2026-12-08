/**
 * Leaf hooks between hot runtime paths and the layout runtime.
 *
 * Registries, launch, and the poller nudge the layout controller through
 * these functions instead of importing it, so the layout modules stay out of
 * their import graphs. Every hook is a no-op until the layout runtime
 * installs it, and a failing hook never reaches the caller.
 */

/** A session owner token, or the parent session id that keys a controller. */
export type LayoutChangeOwner =
  | { readonly id: number; readonly generation: number }
  | string
  | undefined;

export type LayoutChangeReason =
  | "registered"
  | "removed"
  | "status"
  | "cancelled"
  | "job"
  | "tick";

type ChangeHook = (
  owner: LayoutChangeOwner,
  reason: LayoutChangeReason,
) => void;
type GuidanceUpdater = (layoutActive: boolean) => void;

interface LayoutHookState {
  change?: ChangeHook;
  guidance: WeakMap<object, GuidanceUpdater>;
}

const HOOKS_KEY = Symbol.for("pi-subagentura.layout-hooks");

/** On globalThis so reloaded module copies share one set of hooks. */
function hooks(): LayoutHookState {
  const holder = globalThis as typeof globalThis & {
    [HOOKS_KEY]?: LayoutHookState;
  };
  return (holder[HOOKS_KEY] ??= { guidance: new WeakMap() });
}

export function setLayoutChangeHook(hook: ChangeHook | undefined): void {
  hooks().change = hook;
}

/** Agents of `owner` spawned, settled, or closed. Never throws. */
export function notifyLayoutChange(
  owner: LayoutChangeOwner,
  reason: LayoutChangeReason,
): void {
  const hook = hooks().change;
  if (hook === undefined || owner === undefined) return;
  try {
    hook(owner, reason);
  } catch {
    // Layout management is advisory; it must never break the caller.
  }
}

/**
 * Register how the interactive tool for `pi` switches its `background`
 * parameter text between the layout and the classic wording.
 */
export function setLayoutGuidanceUpdater(
  pi: object,
  updater: GuidanceUpdater,
): void {
  hooks().guidance.set(pi, updater);
}

export function updateLayoutGuidance(pi: object, layoutActive: boolean): void {
  const updater = hooks().guidance.get(pi);
  if (updater === undefined) return;
  try {
    updater(layoutActive);
  } catch {
    // Keeping the previous tool text is harmless.
  }
}
