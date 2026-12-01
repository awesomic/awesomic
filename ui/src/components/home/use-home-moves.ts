import * as Sentry from "@sentry/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { agentMoveRefusal, moveAgentTask } from "@/api/agent-task-move";
import type { HomeColumn, HomeResponse, HomeTask } from "@/api/home";
import {
  getHumanMoveOptions,
  type HumanMoveOptions,
  humanMoveRefusal,
  humanStatusErrorReason,
  moveHumanTask,
} from "@/api/human-task";
import type { FinishOutcome } from "@/components/human-task/finish-task-modal";
import { boardMoveOptionsFor, homeMoveAction, moveOptionsBatches, movesThroughWorker } from "@/lib/home-task-moves";
import { shouldReportApiError } from "@/lib/sentry-api-error";

/** A failed options read is tried again a few times, then left until the board's tasks change. */
const OPTIONS_RETRIES = 2;
const OPTIONS_RETRY_MS = 5_000;

/** Consuming a rejection removes it from the unhandled path, so report what the policy would. */
function reportUnexpected(error: unknown): void {
  if (shouldReportApiError(error) !== false) Sentry.captureException(error);
}

interface HomeMoveSource {
  columns: HomeResponse["columns"];
  showTaskInColumn: (taskId: string, column: HomeColumn) => void;
  settleMove: () => void;
}

/**
 * Moving tasks between My Tasks columns. Two systems own that decision, and the board renders
 * both without picking between them: the Marketplace answers which columns a Marketplace task may
 * go to (one move-options batch for the board, asked again only when its set of tasks changes or
 * after a move, never on the poll) and whether the move lands, while a person's placement of an AI
 * task is the worker's to write and to answer for. A drop on Done opens the rating dialog
 * (`finishingTask`) instead of moving: for a Marketplace task, Done is reached only by finishing.
 */
export function useHomeMoves(home: HomeMoveSource) {
  const [humanOptions, setHumanOptions] = useState<Record<string, HumanMoveOptions | null>>({});
  const [optionsRound, setOptionsRound] = useState(0);
  const optionsFailuresRef = useRef(0);
  // One move at a time: the board holds a single moved card against the poll.
  const movingRef = useRef(false);
  // A drop on Done waits in Done for the rating dialog: `landed` once the finish is saved.
  const [finishing, setFinishing] = useState<{ task: HomeTask; from: HomeColumn; landed: boolean } | null>(null);
  const { batches, key } = useMemo(() => moveOptionsBatches(home.columns), [home.columns]);
  // One record per card for the menu and the landing slot to read: the Marketplace's answers where
  // it has them, the board's own for an AI card and for any card waiting for a plan (which neither
  // the Marketplace nor the worker answers for a member without a plan).
  const moveOptions = useMemo(
    () => ({ ...humanOptions, ...boardMoveOptionsFor(home.columns) }),
    [humanOptions, home.columns],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the batches; `optionsRound` asks again after a move or a failed read.
  useEffect(() => {
    // A move in flight changes its card's column twice (optimistic, maybe back); the read after it
    // settles (`optionsRound`) is the one that counts, so the board asks once per move, not three times.
    if (batches.length === 0 || movingRef.current) return;
    let cancelled = false;
    let retry: number | undefined;
    Promise.all(batches.map((batch) => getHumanMoveOptions(batch)))
      .then((answers) => {
        if (cancelled) return;
        optionsFailuresRef.current = 0;
        setHumanOptions(Object.assign({}, ...answers));
      })
      // No answer leaves the cards without move affordances; nothing is guessed in their place.
      .catch((error) => {
        reportUnexpected(error);
        if (cancelled || optionsFailuresRef.current >= OPTIONS_RETRIES) return;
        optionsFailuresRef.current += 1;
        retry = window.setTimeout(() => setOptionsRound((round) => round + 1), OPTIONS_RETRY_MS);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, [key, optionsRound]);

  const { showTaskInColumn, settleMove } = home;

  /**
   * Placing an AI card. The worker owns this one end to end: it writes the task's status, may stop
   * the agent that was working on it, and answers with the column the task ended up in.
   */
  const moveAgentTaskOnBoard = useCallback(
    async (task: HomeTask, column: HomeColumn) => {
      const from = task.column;
      movingRef.current = true;
      showTaskInColumn(task.id, column);
      try {
        const result = await moveAgentTask(task.id, column);
        // The worker's column wins over the one the card was dropped on: a write that lost a race
        // with a turn claim settles somewhere else, and the card follows it rather than staying
        // where it was asked to go.
        if (result.column !== column) showTaskInColumn(task.id, result.column);
        if (result.interrupted) toast.info("The agent stopped working on this task.");
      } catch (error) {
        showTaskInColumn(task.id, from);
        const refusal = agentMoveRefusal(error);
        if (!refusal) reportUnexpected(error);
        toast.error(refusal ?? "We couldn't move this task. Try again.");
      } finally {
        movingRef.current = false;
        settleMove();
      }
    },
    [settleMove, showTaskInColumn],
  );

  const requestMove = useCallback(
    /** `holdShown`: the card already shows why Active is refused (`useHomeTalentHolds`), with its button. */
    async (task: HomeTask, column: HomeColumn, holdShown = false) => {
      if (movingRef.current) return;
      // An AI card skips the Marketplace's vocabulary entirely: it has no finish flow to enter, and
      // its options are not the ones that decide the move. One waiting for a plan reads the board's
      // answer below instead, so its drop is refused here and never sent.
      if (movesThroughWorker(task)) {
        await moveAgentTaskOnBoard(task, column);
        return;
      }
      const action = homeMoveAction(moveOptions[task.id]?.[column]);
      if (action === "none") return;
      if (typeof action === "object") {
        if (holdShown && column === "active") {
          // The card says why already; the answer may be stale (a plan bought in another tab), so ask again.
          setOptionsRound((round) => round + 1);
          return;
        }
        toast.error(action.refused);
        return;
      }
      movingRef.current = true;
      const from = task.column;
      // Its answers describe the column it is leaving; hide its move controls until fresh ones arrive.
      setHumanOptions((current) => ({ ...current, [task.id]: null }));
      showTaskInColumn(task.id, column);
      if (action === "finish") {
        // The card waits in Done while the rating dialog is open; `endFinish` settles it either way.
        setFinishing({ task, from, landed: false });
        return;
      }
      try {
        await moveHumanTask(task.id, column);
      } catch (error) {
        showTaskInColumn(task.id, from);
        const refusal = humanMoveRefusal(error);
        if (!refusal) reportUnexpected(error);
        toast.error(refusal?.reason ?? humanStatusErrorReason(error) ?? "We couldn't move this task. Try again.");
      } finally {
        movingRef.current = false;
        settleMove();
        setOptionsRound((round) => round + 1);
      }
    },
    [moveAgentTaskOnBoard, moveOptions, settleMove, showTaskInColumn],
  );

  const finishLanded = useCallback(() => setFinishing((current) => current && { ...current, landed: true }), []);
  const endFinish = useCallback(
    (outcome: FinishOutcome) => {
      if (!finishing) return;
      // Nothing was sent, so the card goes back to the column it was dragged from.
      if (outcome === "cancelled") showTaskInColumn(finishing.task.id, finishing.from);
      setFinishing(null);
      movingRef.current = false;
      // The board read after this shows the finished task in Done and a next task picked in the dialog in Active.
      settleMove();
      setOptionsRound((round) => round + 1);
    },
    [finishing, settleMove, showTaskInColumn],
  );

  return {
    moveOptions,
    requestMove,
    finishingTask: finishing?.task ?? null,
    pendingTaskId: finishing && !finishing.landed ? finishing.task.id : null,
    finishLanded,
    endFinish,
  };
}
