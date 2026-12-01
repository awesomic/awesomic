import { recordFirstGenerationFromDocsAttribution } from "@/lib/docs-attribution";
import { buildInstantReadSubmissionState } from "@/lib/instant-read-boot";
import { useTaskStore } from "@/stores/task-store";

/**
 * What a new task's first agent send leaves behind. A send that ran is the account's first
 * generation from a docs link, if it came from one. A send saved On hold generated nothing yet
 * (its first generation is the one Start task runs), and the task page reads the listed row
 * `createTask` added, so that row is marked held now. The list is not read again here: from
 * `/new` the held message reads as background activity on another chat and raises a
 * "New activity" toast for the task the person is about to open.
 */
export function settleFirstSend(taskId: string, held: boolean): void {
  if (held) useTaskStore.getState().updateTask(taskId, { holdReason: "billing" });
  else void recordFirstGenerationFromDocsAttribution();
}

/**
 * Whether the new task is also posted to its project's chat. A Free member's writes are view
 * only, and `messages.create` is not one the plan guard lets through, so their held task is
 * not posted: the task page's hold card is where it waits.
 */
export function postsProjectMessage(input: { held: boolean; freeMember: boolean }): boolean {
  return !(input.held && input.freeMember);
}

/**
 * The task page's navigation state after the first send: the instant read of the turn that
 * started, or nothing for a held send, which has no turn to show starting and opens on its card.
 */
export function firstSendNavigationState(sessionId: string | null | undefined, held: boolean) {
  return sessionId && !held ? buildInstantReadSubmissionState(sessionId) : undefined;
}
