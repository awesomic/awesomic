/**
 * A child agent's own transcript, by size only, for the host's estimate of the
 * usage its provider never reported (queue/unreported-turn-usage-estimate.ts).
 *
 * A child runs one fresh provider session: its conversation is its prompt and
 * what it streamed. The root's estimate reads the stored transcript; a child's
 * rows are still being persisted when it settles, so the runner keeps the same
 * rows here, from the events it consumed, and hands them over in memory. Each
 * row is measured as the JSON of its normalized event: close to, not exactly,
 * the stored row (which adds the child's id and model and may truncate a large
 * tool input), and well inside what a chars-per-token estimate can resolve.
 */

import type { TranscriptSizeRow, TurnTranscriptSizes } from "@/queue/unreported-turn-usage-estimate.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";

/** The prompt is row 0, so every streamed row is in the child's one turn. */
const PROMPT_SEQ = 0;

export function createChildTranscriptSizes(prompt: string): TurnTranscriptSizes {
  return {
    rows: [
      {
        seq: PROMPT_SEQ,
        role: "user",
        messageType: "message",
        chars: JSON.stringify({ type: "message", role: "user", text: prompt }).length,
      },
    ],
    turnSeq: PROMPT_SEQ,
    contextFromSeq: PROMPT_SEQ,
  };
}

/** Rows a stored transcript holds for the child's model output and tool results. */
function transcriptRow(event: NormalizedEvent): Pick<TranscriptSizeRow, "role" | "messageType"> | null {
  switch (event.type) {
    case "message":
      // Only the child's own replies: a user-role row would open a new turn.
      return event.role === "assistant" ? { role: "assistant", messageType: "message" } : null;
    case "thinking":
      return { role: "assistant", messageType: "thinking" };
    case "tool_use":
      return { role: "assistant", messageType: "tool_use" };
    case "tool_result":
      return { role: "tool", messageType: "tool_result" };
    default:
      return null;
  }
}

export function observeChildTranscriptEvent(sizes: TurnTranscriptSizes, event: NormalizedEvent): void {
  const row = transcriptRow(event);
  if (!row) return;
  sizes.rows.push({ seq: sizes.rows.length, ...row, chars: JSON.stringify(event).length });
}
