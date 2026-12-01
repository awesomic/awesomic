export interface AutoStartDecision {
  /** Start the recording take now. */
  start: boolean;
  /** The next value for the "already consumed" latch. */
  consumed: boolean;
}

/**
 * Rising-edge latch for the mobile collapsed-mic hand-off: the take must start
 * exactly once when `autoStart` flips to true, and re-arm only after it drops
 * back to false. Pure so the collapsed-mic auto-start contract is covered in CI.
 */
export function resolveAutoStart(autoStart: boolean, consumed: boolean): AutoStartDecision {
  if (!autoStart) return { start: false, consumed: false };
  if (consumed) return { start: false, consumed: true };
  return { start: true, consumed: true };
}
