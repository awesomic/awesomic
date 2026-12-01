import * as v from "valibot";
import { request } from "./client";

/** Mirrors the closed vote list in worker-engine/src/api/routes/agent-message-feedback.ts. */
export type FeedbackVote = "up" | "down";

const VoteSchema = v.picklist(["up", "down"]);
const VoteRefSchema = v.object({ messageId: v.string(), vote: v.nullable(VoteSchema) });
const TaskVotesSchema = v.object({ votes: v.array(v.object({ messageId: v.string(), vote: VoteSchema })) });

/** Thumbs up or down on a reply's result card. Replaces the person's earlier vote. */
export function setMessageFeedback(messageId: string, vote: FeedbackVote): Promise<unknown> {
  return request<unknown>(`/agent/messages/${encodeURIComponent(messageId)}/feedback`, {
    method: "PUT",
    body: { vote },
    retry: false,
    schema: VoteRefSchema,
  });
}

/** Takes the person's vote back. */
export function clearMessageFeedback(messageId: string): Promise<unknown> {
  return request<unknown>(`/agent/messages/${encodeURIComponent(messageId)}/feedback`, {
    method: "DELETE",
    retry: false,
    schema: VoteRefSchema,
  });
}

/** The person's own votes in one chat, so a reloaded card shows what they chose. */
export async function fetchTaskFeedback(taskId: string): Promise<Record<string, FeedbackVote>> {
  const { votes } = await request<v.InferOutput<typeof TaskVotesSchema>>(
    `/agent/tasks/${encodeURIComponent(taskId)}/feedback`,
    { schema: TaskVotesSchema },
  );
  return Object.fromEntries(votes.map((entry) => [entry.messageId, entry.vote]));
}
