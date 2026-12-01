import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSessionStatus } from "@/api/agent-session";
import { type TaskConversationState, useTaskConversationStore } from "../../stores/task-conversation-store";
import type { FollowUpComposerSnapshot } from "./follow-up-restore";

/** A follow-up the server accepted while a turn was running; it runs after that turn. */
export interface ServerQueuedPrompt {
  id: string;
  content: string;
  /**
   * What the send took out of the composer; a cancellation puts it back. A send
   * from the on-screen queue has none: it goes out after the turn ended, so a
   * cancellation of it returns its text.
   */
  composer?: FollowUpComposerSnapshot;
  /** A Stop was pressed on this screen after this follow-up was queued, so that Stop cancels it. */
  stoppedAfterQueued?: boolean;
}

/**
 * Session states after which the worker still runs a follow-up queued behind
 * the turn: it waits through a running turn, and a first delivery runs after an
 * idle, question or error ending. `interrupted` is decided by who stopped the
 * turn; any other state (archived, or one added later) cancels the follow-up.
 */
const STATUSES_THAT_KEEP_QUEUED_FOLLOW_UPS: ReadonlySet<AgentSessionStatus> = new Set([
  "queued",
  "running",
  "compacting",
  "awaiting_user",
  "idle",
  "error",
]);

/**
 * Whether a follow-up the server holds was cancelled by the session reaching
 * `status`. A Stop cancels the follow-ups queued before it, so only those whose
 * Stop was pressed on this screen are cancelled; one sent after the Stop still
 * runs, and so does every follow-up after an interruption this screen did not
 * ask for — Studio cutting the turn off (an update restarting the worker, the
 * project computer restarting). Those stay listed until they start.
 */
export function queuedFollowUpCancelled(status: AgentSessionStatus | null, stoppedAfterQueued: boolean): boolean {
  if (status === null || STATUSES_THAT_KEEP_QUEUED_FOLLOW_UPS.has(status)) return false;
  if (status === "interrupted") return stoppedAfterQueued;
  return true;
}

/** Status of the latest lifecycle row in the task's conversation — what the worker last wrote. */
export function latestConversationStatus(
  state: Pick<TaskConversationState, "tasks">,
  taskId: string | undefined,
): AgentSessionStatus | null {
  const items = taskId ? state.tasks[taskId]?.items : undefined;
  if (!items) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.type === "lifecycle") return item.status;
  }
  return null;
}

const NO_STARTED_IDS = "";

/**
 * Ids of `prompts` that already appear in the task's conversation, joined into
 * one string so the store selector returns a stable primitive.
 */
export function startedServerQueuedPromptIds(
  state: Pick<TaskConversationState, "tasks">,
  taskId: string | undefined,
  prompts: readonly ServerQueuedPrompt[],
): string {
  if (!taskId || prompts.length === 0) return NO_STARTED_IDS;
  const items = state.tasks[taskId]?.items;
  if (!items) return NO_STARTED_IDS;
  return prompts
    .filter((prompt) => items.some((item) => item.id === prompt.id))
    .map((prompt) => prompt.id)
    .join(",");
}

/**
 * Follow-ups held by the server queue, shown in the composer until they start.
 * The worker writes a queued follow-up into the conversation under the same id
 * when its turn starts, which is when it leaves the composer. A follow-up the
 * worker cancels is handed to `onCancelled` so its text is not lost.
 */
export function useServerQueuedPrompts(
  taskId: string | undefined,
  stopping: boolean,
  onCancelled: (prompts: readonly ServerQueuedPrompt[]) => void,
  onStop: (() => void) | undefined,
): {
  serverQueuedPrompts: readonly ServerQueuedPrompt[];
  addServerQueuedPrompt: (prompt: ServerQueuedPrompt) => void;
  /** Registers a follow-up send that is still waiting for the server's answer. */
  trackFollowUpSend: (send: Promise<unknown>) => void;
  /** Stop, once any follow-up send in flight has been answered. */
  stop: () => void;
  waitingToStop: boolean;
} {
  const [serverQueuedPrompts, setServerQueuedPrompts] = useState<ServerQueuedPrompt[]>([]);
  // Follow-ups belong to one chat; opening another chat in this composer starts empty.
  const [ownerTaskId, setOwnerTaskId] = useState(taskId);
  if (ownerTaskId !== taskId) {
    setOwnerTaskId(taskId);
    setServerQueuedPrompts([]);
  }
  const onCancelledRef = useRef(onCancelled);
  onCancelledRef.current = onCancelled;
  const sessionStatus = useTaskConversationStore(
    useCallback((state: TaskConversationState) => latestConversationStatus(state, taskId), [taskId]),
  );
  const startedIds = useTaskConversationStore(
    useCallback(
      (state: TaskConversationState) => startedServerQueuedPromptIds(state, taskId, serverQueuedPrompts),
      [taskId, serverQueuedPrompts],
    ),
  );

  useEffect(() => {
    if (!startedIds) return;
    const started = new Set(startedIds.split(","));
    setServerQueuedPrompts((prompts) => prompts.filter((prompt) => !started.has(prompt.id)));
  }, [startedIds]);

  useEffect(() => {
    if (!stopping) return;
    setServerQueuedPrompts((prompts) =>
      prompts.some((prompt) => !prompt.stoppedAfterQueued)
        ? prompts.map((prompt) => ({ ...prompt, stoppedAfterQueued: true }))
        : prompts,
    );
  }, [stopping]);

  useEffect(() => {
    const cancelled = serverQueuedPrompts.filter((prompt) =>
      queuedFollowUpCancelled(sessionStatus, prompt.stoppedAfterQueued === true),
    );
    if (cancelled.length === 0) return;
    onCancelledRef.current(cancelled);
    setServerQueuedPrompts((prompts) => prompts.filter((prompt) => !cancelled.includes(prompt)));
  }, [sessionStatus, serverQueuedPrompts]);

  const addServerQueuedPrompt = useCallback((prompt: ServerQueuedPrompt) => {
    setServerQueuedPrompts((prompts) =>
      prompts.some((existing) => existing.id === prompt.id) ? prompts : [...prompts, prompt],
    );
  }, []);

  // The worker drops a follow-up accepted before a Stop and runs one accepted
  // after it, and only the send's answer tells this screen it was accepted. A
  // Stop pressed while that answer is on its way waits for it, so the follow-up
  // is listed when the Stop lands and that Stop hands it back.
  const followUpSendRef = useRef<Promise<unknown> | null>(null);
  const mountedRef = useRef(true);
  const [waitingToStop, setWaitingToStop] = useState(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const trackFollowUpSend = useCallback((send: Promise<unknown>) => {
    followUpSendRef.current = send;
    void Promise.allSettled([send]).then(() => {
      if (followUpSendRef.current === send) followUpSendRef.current = null;
    });
  }, []);
  const stop = useCallback(() => {
    const inFlight = followUpSendRef.current;
    if (!inFlight) {
      onStop?.();
      return;
    }
    setWaitingToStop(true);
    void Promise.allSettled([inFlight]).then(() => {
      if (!mountedRef.current) return;
      setWaitingToStop(false);
      onStop?.();
    });
  }, [onStop]);

  return { serverQueuedPrompts, addServerQueuedPrompt, trackFollowUpSend, stop, waitingToStop };
}
