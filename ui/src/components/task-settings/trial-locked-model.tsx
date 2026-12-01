// Not in the open-source edition. Private source: same path.
// No free trial in this edition: no model or tier is locked, so these never render.
import type { ReactNode } from "react";

export const TRIAL_LOCKED_TAG = "";

export function TrialLockedModelRow(_props: {
  icon: ReactNode;
  label: string;
  mobile?: boolean;
  onOpen: () => void;
}): null {
  return null;
}

export function TrialLockedMenuItem(_props: { className?: string; children: ReactNode }): null {
  return null;
}
