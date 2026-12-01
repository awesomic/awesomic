import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import {
  clearMessageFeedback,
  type FeedbackVote,
  fetchTaskFeedback,
  setMessageFeedback,
} from "../../../api/message-feedback";
import { useAuthStore } from "../../../stores/auth-store";
import { registerAuthenticatedStateReset } from "../../../stores/authenticated-state-registry";
import { createVoteLedger, createVoteQueue } from "./vote-queue";

const EMPTY_VOTES: Readonly<Record<string, FeedbackVote>> = {};
let voteQueue = createVoteQueue();
let voteLedger = createVoteLedger<FeedbackVote>();
/** Which sign-in the queued saves belong to; a sign-out, account switch or impersonation change moves it on. */
let principalEpoch = 0;
// Votes are private to a person. A queued save would otherwise run as whoever is signed in when it
// is dequeued (the API client reads the token then), and its answer would write into the next
// person's card; so the queue and ledger start over and every earlier tap is fenced off.
registerAuthenticatedStateReset("result-feedback", () => {
  principalEpoch += 1;
  voteQueue = createVoteQueue();
  voteLedger = createVoteLedger<FeedbackVote>();
});
const taskFeedbackKey = (principal: string | null, taskId: string) => ["task-feedback", principal, taskId] as const;

/** A save queued by someone who is no longer signed in: dropped, never sent as the next person. */
class StaleVoteError extends Error {}

/**
 * The person's own thumbs on a chat's result cards. Votes load once per chat and
 * are shared by every card in it; a tap changes the card first and the server
 * after, and a failed save puts the old vote back on that card only. Saves of one card run in
 * tap order; the buttons wait for the first load so it cannot overwrite a tap.
 */
export function useResultFeedback(taskId: string | undefined, messageId: string, enabled: boolean) {
  const queryClient = useQueryClient();
  // The cache is owned by the signed-in person: another account opening the same chat reads its own votes.
  const principal = useAuthStore((state) => state.user?.id ?? null);
  const votes = useQuery({
    queryKey: taskFeedbackKey(principal, taskId ?? ""),
    queryFn: () => fetchTaskFeedback(taskId as string),
    enabled: enabled && Boolean(taskId),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const vote = (votes.data ?? EMPTY_VOTES)[messageId] ?? null;
  // Until the first load settles, a tap would be overwritten by it; a failed load leaves the buttons usable.
  const ready = !enabled || !taskId || votes.isSuccess || votes.isError;

  const choose = useCallback(
    (next: FeedbackVote) => {
      if (!taskId) return;
      const key = taskFeedbackKey(principal, taskId);
      const before = queryClient.getQueryData<Record<string, FeedbackVote>>(key) ?? EMPTY_VOTES;
      const current = before[messageId] ?? null;
      // Tapping the chosen thumb again takes the vote back.
      const target = current === next ? null : next;
      const write = (vote: FeedbackVote | null) =>
        queryClient.setQueryData<Record<string, FeedbackVote>>(key, (existing) => {
          const votes = { ...(existing ?? EMPTY_VOTES) };
          if (vote) votes[messageId] = vote;
          else delete votes[messageId];
          return votes;
        });
      write(target);
      // Everything below belongs to the sign-in of this tap; a later one never sees its queue or answer.
      const epoch = principalEpoch;
      const queue = voteQueue;
      const ledger = voteLedger;
      const revision = ledger.begin(messageId, current);
      queue
        .run(messageId, () => {
          if (epoch !== principalEpoch) throw new StaleVoteError();
          return target ? setMessageFeedback(messageId, target) : clearMessageFeedback(messageId);
        })
        .then(
          () => ledger.saved(messageId, target),
          (error: unknown) => {
            if (error instanceof StaleVoteError || epoch !== principalEpoch) return;
            // Put the card back to what the server holds, unless a later tap has changed it since.
            const restore = ledger.failed(messageId, revision);
            if (restore) write(restore.vote);
            toast.error("Couldn't save your feedback. Try again.");
          },
        );
    },
    [messageId, principal, queryClient, taskId],
  );

  return { vote, choose, ready };
}
