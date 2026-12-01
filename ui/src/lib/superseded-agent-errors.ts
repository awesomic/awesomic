/**
 * A recoverable turn failure is stale once a later assistant reply exists in
 * the transcript: the conversation recovered (a retry, resume, or fresh
 * attempt answered the user), so rendering the failure card afterwards
 * misreports a chat that actually succeeded. Non-recoverable errors are never
 * suppressed — they are the terminal record of a turn that truly died.
 */

import type { AgentEventEnvelope } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";

interface SupersededErrorScanRow {
  readonly id: string;
  readonly kind: "assistant_reply" | "recoverable_error" | "other";
}

function supersededIds(rows: readonly SupersededErrorScanRow[]): ReadonlySet<string> {
  const superseded = new Set<string>();
  let pending: string[] = [];
  for (const row of rows) {
    if (row.kind === "recoverable_error") {
      pending.push(row.id);
    } else if (row.kind === "assistant_reply") {
      for (const id of pending) superseded.add(id);
      pending = [];
    }
  }
  return superseded;
}

/** Ids of persisted-transcript error items hidden because a later assistant reply exists. */
export function supersededConversationErrorIds(items: readonly TaskConversationItem[]): ReadonlySet<string> {
  return supersededIds(
    items.map((item) => ({
      id: item.id,
      kind:
        item.type === "message" && item.role === "assistant"
          ? "assistant_reply"
          : item.type === "error" && item.recoverable && item.provider === undefined
            ? "recoverable_error"
            : "other",
    })),
  );
}

/** Ids of live-session error envelopes hidden because a later assistant reply exists. */
export function supersededEnvelopeErrorIds(envelopes: readonly AgentEventEnvelope[]): ReadonlySet<string> {
  return supersededIds(
    envelopes.map((envelope) => ({
      id: envelope.id,
      kind:
        envelope.content.type === "message" && envelope.content.role === "assistant"
          ? "assistant_reply"
          : envelope.content.type === "error" && envelope.content.recoverable && envelope.content.provider === undefined
            ? "recoverable_error"
            : "other",
    })),
  );
}
