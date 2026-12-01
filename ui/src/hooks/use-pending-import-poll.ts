/**
 * usePendingImportPoll — Feature 08, PR2 D1 + PR2-R8.
 *
 * Mounts once per composer (PromptBar / NewChatTypeCards / project chat)
 * and starts a poll loop on the imports store whenever the active task
 * has any `status='pending'` chips. Cancels via AbortController on
 * unmount or task change so navigating away doesn't leak a forever
 * timer.
 *
 * The store's `pollPendingImports` exits early when no chips are
 * pending, so calling this with a quiet task is cheap (one initial
 * sleep + 1 listImports call). For file_folder the chip transitions
 * pending → ready when the 3-phase upload's `complete` lands; the
 * 2 s × 15 budget covers comfortably.
 *
 * **Selector shape — AGENTS.md § Conditional gotchas.** This hook used to subscribe to
 * the entire `importsByKey` map and derive `hasPending` inside the
 * effect. Every store mutation (every poll tick's own `set`) returned
 * a new top-level object reference, re-running the effect, aborting
 * the in-flight poll, and respawning a fresh one — a tight thrash
 * loop that left the chip stuck on pending and burst the `listImports`
 * fetch count. Fix-D commit 21: select a derived boolean instead so
 * Zustand only re-renders us when `false → true` or `true → false`.
 */

import { useEffect } from "react";
import { useImportsStore } from "../stores/imports-store";

export function usePendingImportPoll(taskId: string | null | undefined): void {
  const pollPendingImports = useImportsStore((s) => s.pollPendingImports);
  const hasPending = useImportsStore((s) => {
    if (!taskId) return false;
    const rows = s.importsByKey[taskId];
    if (!rows) return false;
    for (const r of rows) {
      if (r.status === "pending") return true;
    }
    return false;
  });

  useEffect(() => {
    if (!taskId || !hasPending) return;
    const controller = new AbortController();
    void pollPendingImports(taskId, { signal: controller.signal });
    return () => controller.abort();
  }, [taskId, hasPending, pollPendingImports]);
}
