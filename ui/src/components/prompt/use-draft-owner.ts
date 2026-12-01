import { useLayoutEffect, useRef } from "react";

/**
 * Hands a composer the draft of the account that owns it.
 *
 * The account behind a tab can change while a composer stays mounted: another
 * tab can start an impersonation and this tab adopts it without a navigation.
 * The draft on screen then belongs to the account that left, so it is dropped
 * and the draft of the account that is signed in now is read.
 *
 * `read` returns that account's draft, `apply` puts it on screen. The reset
 * runs in a layout effect, so it lands before the browser can hand the tab a
 * keystroke: no edit can write the old account's words under the new account.
 * `apply` must not write the draft back — the store already holds it, and a
 * read that came back empty must not retire the draft the handoff restored.
 *
 * Both callbacks run only when the owner actually changed, so they are free to
 * be re-created on a render that changed nothing about the draft.
 */
export function useDraftOwner<T>(ownerId: string | null, read: () => T, apply: (draft: T) => void): void {
  const ownerRef = useRef(ownerId);
  useLayoutEffect(() => {
    if (ownerRef.current === ownerId) return;
    ownerRef.current = ownerId;
    apply(read());
  }, [ownerId, read, apply]);
}
