import { useEffect, useState } from "react";
import { type AgentSessionStatus, listPendingAgentQuestions, type PendingAgentQuestion } from "../api/agent-session";

const NO_PENDING_QUESTIONS: readonly PendingAgentQuestion[] = [];
/** Waits before each retry of a failed read; the card is the only way to answer, so one failure is not final. */
const PENDING_QUESTIONS_RETRY_DELAYS_MS = [1_000, 4_000] as const;

/**
 * The server's pending questions for the active session, read each time the
 * chat starts waiting on the user. A long chat's history may not reach the
 * page that holds the ask; this is the source that always has it.
 */
export function useServerPendingQuestions(
  sessionId: string | null,
  status: AgentSessionStatus | null,
): readonly PendingAgentQuestion[] {
  const key = sessionId !== null && status === "awaiting_user" ? sessionId : null;
  const [loaded, setLoaded] = useState<{ key: string; items: readonly PendingAgentQuestion[] } | null>(null);

  useEffect(() => {
    // Each wait reads afresh: the list from the previous wait holds the question just answered.
    setLoaded(null);
    if (key === null) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const read = (attempt: number): void => {
      listPendingAgentQuestions(key)
        .then((items) => {
          if (!cancelled) setLoaded({ key, items });
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          const delay = PENDING_QUESTIONS_RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            // History and the live stream still draw a question they carry; only
            // the fallback for one the page has not loaded is lost for this wait.
            console.warn("[useServerPendingQuestions] could not read pending questions", error);
            return;
          }
          retryTimer = setTimeout(() => read(attempt + 1), delay);
        });
    };
    read(0);
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [key]);

  return key !== null && loaded?.key === key ? loaded.items : NO_PENDING_QUESTIONS;
}
