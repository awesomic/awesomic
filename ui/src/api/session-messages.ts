import * as v from "valibot";
import { buildQuery } from "../utils/query-builder";
import { type AgentEventEnvelope, parseAgentEventEnvelope } from "./agent-session";
import { request } from "./client";

const SessionMessagesResponseSchema = v.strictObject({
  messages: v.array(v.unknown()),
  nextFromSeq: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

export interface SessionMessagesPage {
  messages: AgentEventEnvelope[];
  /** Where "Show more steps" resumes; null once the range is fully loaded. */
  nextFromSeq: number | null;
}

export interface FetchSessionMessagesOptions {
  fromSeq: number;
  toSeq: number;
  signal?: AbortSignal;
}

/** One session's full rows for an inclusive seq range — the detail behind a collapsed tool group. */
export async function fetchSessionMessages(
  sessionId: string,
  options: FetchSessionMessagesOptions,
): Promise<SessionMessagesPage> {
  const path = `/agent/sessions/${encodeURIComponent(sessionId)}/messages${buildQuery({
    from_seq: options.fromSeq,
    to_seq: options.toSeq,
  })}`;
  const page = await request<v.InferOutput<typeof SessionMessagesResponseSchema>>(path, {
    schema: SessionMessagesResponseSchema,
    retry: false,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const messages: AgentEventEnvelope[] = [];
  for (const raw of page.messages) {
    // Same envelope boundary as the live stream: one malformed row is skipped, not fatal.
    try {
      messages.push(parseAgentEventEnvelope(raw));
    } catch {
      // Dropped on purpose; the rest of the group still renders.
    }
  }
  return { messages, nextFromSeq: page.nextFromSeq };
}
