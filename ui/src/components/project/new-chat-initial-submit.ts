import { buildSendMessageBody, type SendMessageInput } from "@/api/agent-session";
import { fetchBriefPlan, startBrief } from "@/api/brief-planner";
import { ApiError } from "@/api/client";
import { sendMessageReportingFiles } from "@/lib/send-message-reporting-files";
import { usePlannerStartStore } from "@/stores/planner-start-store";

/**
 * The new task's first turn (AWE-243).
 *
 * With the planner off the server answers "skipped" and the message goes out
 * exactly as today. With it on, the task opens on its planning step and the
 * very body `sendMessage` would send is kept for "Build my version", so a
 * planned task carries everything the same request would carry directly.
 *
 * A start that failed may still have planned (its answer lost), so the plan is
 * read back first. Only when there is none — or the server is unreachable, and
 * the person's prompt must not be lost over it — does the message go out.
 *
 * A task copied from a Trend starts the planner as a remix of it (AWE-245), so
 * it asks only how to make the template theirs, never what to build.
 *
 * The planner has no deadline (#4710): while it reads the request, the New
 * chat page shows its progress (`PlannerStartProgress`, fed by this start).
 */
export async function sendNewChatFirstTurn(
  input: {
    /** The words the planner plans from. */
    prompt: string;
    modelId: string | null;
    /** The Trend this task was copied from, if any. */
    trendItemId?: string | null;
    message: SendMessageInput;
    idempotencyKey: string;
  },
  /** The api calls, injected in tests. */
  calls: {
    start?: typeof startBrief;
    reconcile?: (taskId: string) => Promise<unknown>;
    send?: (
      input: SendMessageInput,
      options: { idempotencyKey: string },
    ) => Promise<{ sessionId: string; held?: "billing" | undefined }>;
  } = {},
): Promise<{ kind: "planned" } | { kind: "sent"; sessionId: string; held: boolean }> {
  const { start = startBrief, reconcile = fetchBriefPlan, send = sendMessageReportingFiles } = calls;
  const { taskId, ...submission } = buildSendMessageBody(input.message);
  const source = input.trendItemId ? { source: { kind: "remix" as const, galleryItemId: input.trendItemId } } : {};
  let planned: boolean;
  let briefContext: string | null = null;
  const progress = usePlannerStartStore.getState();
  progress.begin(input.prompt);
  try {
    const started = await start(
      taskId,
      { prompt: input.prompt, modelId: input.modelId, submission, ...source },
      progress.progress,
    );
    planned = !("skipped" in started);
    briefContext = "skipped" in started ? started.briefContext : null;
  } catch (error) {
    // Logged apart from a network failure: a 409 is a remix the server could
    // not match to the task's copy. The message still goes out as today.
    if (error instanceof ApiError) console.warn("[brief-planner] start refused, sending as today", error.status);
    planned = await reconcile(taskId).then(
      () => true,
      () => false,
    );
  } finally {
    progress.end();
  }
  if (planned) return { kind: "planned" };
  // A request that needed no questions still carries what the planner knew
  // (the team's saved brand), after the words: every position in the message
  // points into the words, so none of them moves.
  const message = briefContext
    ? { ...input.message, content: `${input.message.content}\n\n${briefContext}` }
    : input.message;
  const sent = await send(message, { idempotencyKey: input.idempotencyKey });
  return { kind: "sent", sessionId: sent.sessionId, held: sent.held === "billing" };
}
