import { useEffect, useRef } from "react";

/**
 * Runs `close` whenever the shell switches between the phone and the desktop
 * layout — never on mount, never on an ordinary re-render.
 *
 * A composer's picker sheets (model, effort, context, add, project) are phone
 * branches: folding or unfolding an iPhone Duo swaps that branch out instead of
 * closing what it had open, so the open flag outlives its sheet. Switching back
 * would then pop the last sheet open by itself, and while the flag is stuck on
 * the pill composer also treats a drawer as open and never collapses. Closing
 * on the switch is the same latch the sidebar's overlay uses.
 */
export function useCloseOnShellSwitch(mobile: boolean, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  const shell = useRef(mobile);
  useEffect(() => {
    if (shell.current === mobile) return;
    shell.current = mobile;
    closeRef.current();
  }, [mobile]);
}
