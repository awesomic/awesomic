import { useCallback, useEffect, useRef, useState } from "react";
import type { PromptAttachment } from "../api/agent-session";
import {
  adjustBrief,
  answerBrief,
  type BriefAnswer,
  type BriefExtras,
  type BriefOutcome,
  type BriefPlan,
  buildBrief,
  chooseBriefSiteIntent,
  confirmBriefBrand,
  fetchBriefPlan,
  fetchPlannerDecision,
  type PlannerDecision,
  type PlannerProgress,
  type PlannerSwitchedOff,
  retryBrief,
} from "../api/brief-planner";
import { ApiError } from "../api/client";
import { MAX_BRIEF_NOTES_CHARS, readBriefNotes, writeBriefNotes } from "../lib/brief-planner/notes";
import { briefTakesComposer } from "../lib/brief-planner/plan";
import { useAbortableRequest } from "./use-abortable-request";
import { useBriefBrandPoll } from "./use-brief-brand-poll";

/**
 * The planning step on one task (AWE-243, #4710): the one place the UI reads
 * and writes the server's plan, so the thread, the question card and the
 * composer always agree.
 *
 * The planner has no deadline: a planning request (a follow-up round, a retry)
 * streams the model's progress, kept here as `progress` while it runs. A task
 * the planner sent straight to build has no plan; its decision is read instead,
 * so the chat can show the plan it follows.
 */

export { MAX_BRIEF_NOTES_CHARS };

/** The planner at work: its summarized thinking so far, and whether it is writing the plan. */
export interface PlannerRunProgress {
  thinking: string;
  writing: boolean;
}

export interface BriefPlannerController {
  /** The plan on the task, or null when the task has none. */
  plan: BriefPlan | null;
  /** The planner's decision on a task it sent straight to build (no plan); null otherwise. */
  straightDecision: PlannerDecision | null;
  loading: boolean;
  /** True while an answer, a build, a retry or a brand confirmation is in flight. */
  busy: boolean;
  /** Non-null while the planner is planning a round on screen. */
  progress: PlannerRunProgress | null;
  error: string | null;
  /**
   * The planner was switched off while this plan was open: it plans nothing
   * more, and Build sends the request with what is already known.
   */
  plannerOff: boolean;
  /** The error came from a build, so the retry builds again rather than reloading the plan. */
  buildFailed: boolean;
  /** Sends the round on screen with these answers. True when the server saved it. */
  answer: (answers: BriefAnswer[]) => Promise<boolean>;
  /** "Adjust answers" on a Ready brief: each round's answers as changed. True when saved. */
  adjust: (rounds: Array<{ round: number; answers: BriefAnswer[] }>) => Promise<boolean>;
  /** "Try again" on a plan whose planning failed. */
  retryPlanning: () => Promise<void>;
  /** A note for the build, typed in the composer while the brief is open. Throws when refused. */
  answerFromComposer: (text: string) => Promise<void>;
  /** The notes typed after the brief was ready; the build carries them. */
  notes: string[];
  build: (outcome: BriefOutcome, extras?: BriefExtras) => Promise<void>;
  /** "My brand" or "Reference" for a site the client named (#4462). */
  chooseSite: (url: string, intent: "own" | "reference") => Promise<void>;
  /** "Use this brand": keeps the brand the lookup found as the team's brand. */
  confirmBrand: () => Promise<void>;
  /** Repeats what failed: the same build, the same answers after a 5xx or a network failure, else a reload. */
  retry: () => Promise<void>;
}

function switchedOff(result: BriefPlan | PlannerSwitchedOff | null): result is PlannerSwitchedOff {
  return result !== null && "switchedOff" in result;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function useBriefPlanner(
  taskId: string | null,
  /**
   * Called after a build the server accepted: the build opened the task's
   * session, and the chat must adopt it or the agent's answer never arrives.
   */
  onBuilt?: (sent: {
    sessionId: string;
    messageId: string;
    content: string;
    queued: boolean;
    attachments: PromptAttachment[];
  }) => void,
): BriefPlannerController {
  const [plan, setPlan] = useState<BriefPlan | null>(null);
  const [straightDecision, setStraightDecision] = useState<PlannerDecision | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [loading, setLoading] = useState(taskId !== null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<PlannerRunProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [plannerOff, setPlannerOff] = useState(false);
  /** The build that failed, so the retry repeats it exactly (a failed skip stays a skip). */
  const [failedBuild, setFailedBuild] = useState<{ outcome: BriefOutcome; extras?: BriefExtras } | null>(null);
  /** The answer that failed; `refused` (below 500) answers can never land, so the retry reloads instead. */
  const [failedAnswer, setFailedAnswer] = useState<{ answers: BriefAnswer[]; refused: boolean } | null>(null);
  /** Which request is the live one: a request started before the person moved away is stale. */
  const requestTokenRef = useRef(0);
  /** The notes as they are right now, so two sends in one tick both land and Build reads the latest. */
  const notesRef = useRef<string[]>([]);
  /** A ref, not state: two clicks in one tick must not both answer or build. */
  const requestInFlightRef = useRef(false);
  /**
   * A planning request left behind (another task, the page closed, a newer
   * request) stops the planner's call instead of paying for an answer nobody reads.
   */
  const requests = useAbortableRequest(taskId);
  /** A request still in flight when the person moved to another task must not land on the new one. */
  const currentTaskIdRef = useRef<string | null>(taskId);

  useEffect(() => {
    currentTaskIdRef.current = taskId;
  }, [taskId]);

  const load = useCallback(async (id: string): Promise<void> => {
    if (currentTaskIdRef.current !== id) return;
    setLoading(true);
    try {
      const loaded = await fetchBriefPlan(id);
      if (currentTaskIdRef.current !== id) return;
      setPlan(loaded);
      setError(null);
    } catch (err) {
      if (currentTaskIdRef.current !== id) return;
      // 404 is the ordinary case: the planner is off, sent the task straight to build, or the task predates it.
      if (err instanceof ApiError && err.status === 404) {
        setPlan(null);
        setError(null);
        const decision = await fetchPlannerDecision(id).catch(() => null);
        if (currentTaskIdRef.current === id) setStraightDecision(decision?.outcome === "complete" ? decision : null);
      } else {
        setError(errorMessage(err, "The brief could not be loaded."));
      }
    } finally {
      if (currentTaskIdRef.current === id) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // The previous task's plan must not hold this task's composer while it loads or if it fails.
    setPlan(null);
    setStraightDecision(null);
    setError(null);
    setProgress(null);
    setFailedBuild(null);
    setFailedAnswer(null);
    setPlannerOff(false);
    notesRef.current = taskId ? readBriefNotes(taskId) : [];
    setNotes(notesRef.current);
    requestTokenRef.current += 1;
    requestInFlightRef.current = false;
    setBusy(false);
    if (taskId) void load(taskId);
    else setLoading(false);
  }, [taskId, load]);

  useBriefBrandPoll(taskId, plan, setPlan, currentTaskIdRef);

  /** Takes the guard for one request and names it, so only that request releases it. */
  const beginRequest = useCallback((): number => {
    requestInFlightRef.current = true;
    setBusy(true);
    requests.begin();
    requestTokenRef.current += 1;
    return requestTokenRef.current;
  }, [requests]);
  const { signal } = requests;
  const isLive = useCallback((token: number): boolean => requestTokenRef.current === token, []);
  const endRequest = useCallback((token: number): void => {
    if (requestTokenRef.current !== token) return;
    requestInFlightRef.current = false;
    setBusy(false);
    setProgress(null);
  }, []);
  /** The planner's progress for the live request only. */
  const watch = useCallback(
    (token: number) =>
      (event: PlannerProgress): void => {
        if (!isLive(token)) return;
        setProgress((current) => {
          const base = current ?? { thinking: "", writing: false };
          return event.type === "thinking"
            ? { ...base, thinking: base.thinking + event.text }
            : { ...base, writing: true };
        });
      },
    [isLive],
  );

  const answer = useCallback(
    async (answers: BriefAnswer[]): Promise<boolean> => {
      if (!taskId || !plan || plan.status !== "planning" || requestInFlightRef.current) return false;
      const token = beginRequest();
      setProgress({ thinking: "", writing: false });
      setFailedBuild(null);
      setFailedAnswer(null);
      try {
        const next = await answerBrief(taskId, { round: plan.rounds.length, answers }, watch(token), signal());
        if (!isLive(token)) return false;
        setError(null);
        if (switchedOff(next)) {
          setPlannerOff(true);
          return false;
        }
        setPlan(next);
        return true;
      } catch (err) {
        if (!isLive(token)) return false;
        const refused = err instanceof ApiError && err.status < 500;
        // A refused answer can never land: the plan moved on, so the card is read again instead of staying on a stale round.
        if (refused) await load(taskId);
        if (!isLive(token)) return false;
        setError(errorMessage(err, "The answers could not be saved."));
        setFailedAnswer({ answers, refused });
        return false;
      } finally {
        endRequest(token);
      }
    },
    [taskId, plan, load, beginRequest, isLive, endRequest, watch, signal],
  );

  const adjust = useCallback(
    async (rounds: Array<{ round: number; answers: BriefAnswer[] }>): Promise<boolean> => {
      if (!taskId || !plan || requestInFlightRef.current) return false;
      const token = beginRequest();
      try {
        const next = await adjustBrief(taskId, { rounds });
        if (!isLive(token)) return false;
        setError(null);
        if (switchedOff(next)) {
          setPlannerOff(true);
          return true;
        }
        setPlan(next);
        return true;
      } catch (err) {
        if (!isLive(token)) return false;
        if (err instanceof ApiError && err.status < 500) await load(taskId);
        setError(errorMessage(err, "The answers could not be saved."));
        return false;
      } finally {
        endRequest(token);
      }
    },
    [taskId, plan, load, beginRequest, isLive, endRequest],
  );

  const retryPlanning = useCallback(async (): Promise<void> => {
    if (!taskId || !plan || requestInFlightRef.current) return;
    const token = beginRequest();
    setProgress({ thinking: "", writing: false });
    try {
      const next = await retryBrief(taskId, watch(token), signal());
      if (!isLive(token)) return;
      setError(null);
      if (switchedOff(next)) setPlannerOff(true);
      else setPlan(next);
    } catch (err) {
      if (!isLive(token)) return;
      if (err instanceof ApiError && err.status < 500) await load(taskId);
      setError(errorMessage(err, "Planning could not start again."));
    } finally {
      endRequest(token);
    }
  }, [taskId, plan, load, beginRequest, isLive, endRequest, watch, signal]);

  const answerFromComposer = useCallback(
    async (text: string): Promise<void> => {
      // An open brief (planning, questions skipped, or ready) takes the composer: its words are a note for the build.
      if (!taskId || !briefTakesComposer(plan)) throw new Error("This brief is not waiting for a note.");
      if (requestInFlightRef.current) throw new Error("Your build is already starting.");
      const note = text.trim();
      if (!note) return;
      const next = [...notesRef.current, note];
      if (next.join("\n").length > MAX_BRIEF_NOTES_CHARS) {
        throw new Error("Notes for the build can be up to 2,000 characters in total.");
      }
      notesRef.current = next;
      setNotes(next);
      writeBriefNotes(taskId, next);
    },
    [taskId, plan],
  );

  const build = useCallback(
    async (outcome: BriefOutcome, extras?: BriefExtras): Promise<void> => {
      if (!taskId || !plan || requestInFlightRef.current) return;
      const token = beginRequest();
      setFailedBuild(null);
      setFailedAnswer(null);
      try {
        // The notes typed after Ready travel with the build, and with a retry of it.
        const carriedNotes = notesRef.current;
        const carried: BriefExtras | undefined =
          carriedNotes.length > 0 && !extras?.notes ? { ...extras, notes: carriedNotes.join("\n") } : extras;
        const result = await buildBrief(taskId, { outcome, ...(carried ? { extras: carried } : {}) });
        writeBriefNotes(taskId, []);
        // A build started before the person moved away never hands its session to the chat now on screen.
        if (!isLive(token)) return;
        if (result.sessionId) {
          onBuilt?.({
            sessionId: result.sessionId,
            messageId: result.messageId ?? "",
            content: result.text ?? "",
            queued: result.queued === true,
            attachments: [],
          });
        }
        notesRef.current = [];
        await load(taskId);
        setError(null);
      } catch (err) {
        // The server puts a failed build's plan back: read it again so the card never stays on `building`.
        if (!isLive(token)) return;
        await load(taskId);
        if (!isLive(token)) return;
        setError(errorMessage(err, "The build could not be started."));
        setFailedBuild({ outcome, ...(extras ? { extras } : {}) });
      } finally {
        endRequest(token);
      }
    },
    [taskId, plan, load, onBuilt, beginRequest, isLive, endRequest],
  );

  const chooseSite = useCallback(
    async (url: string, intent: "own" | "reference"): Promise<void> => {
      if (!taskId || !plan || requestInFlightRef.current) return;
      const token = beginRequest();
      try {
        const next = await chooseBriefSiteIntent(taskId, { url, intent });
        if (!isLive(token)) return;
        if (switchedOff(next)) setPlannerOff(true);
        else setPlan(next);
        setError(null);
      } catch (err) {
        if (!isLive(token)) return;
        if (err instanceof ApiError && err.status < 500) await load(taskId);
        setError(errorMessage(err, "That choice could not be saved."));
      } finally {
        endRequest(token);
      }
    },
    [taskId, plan, load, beginRequest, isLive, endRequest],
  );

  const confirmBrand = useCallback(async (): Promise<void> => {
    if (!taskId || !plan || requestInFlightRef.current) return;
    const token = beginRequest();
    setFailedBuild(null);
    setFailedAnswer(null);
    try {
      await confirmBriefBrand(taskId);
      await load(taskId);
    } catch (err) {
      // A 409 is an answer, not a failure: the team's brand was kept, there was none, or the planner is off.
      if (err instanceof ApiError && err.status === 409) await load(taskId);
      if (!isLive(token)) return;
      const reason = err instanceof ApiError ? (err.body as { status?: unknown } | null)?.status : null;
      setError(
        err instanceof ApiError && err.status === 409
          ? reason === "no_brand"
            ? "This brief has no brand to save yet."
            : reason === "disabled"
              ? "The planner is off, so the brand was not saved."
              : "Your team already has a brand, so we kept it."
          : errorMessage(err, "The brand could not be saved."),
      );
    } finally {
      endRequest(token);
    }
  }, [taskId, plan, load, beginRequest, isLive, endRequest]);

  const retry = useCallback(async (): Promise<void> => {
    if (failedBuild) await build(failedBuild.outcome, failedBuild.extras);
    else if (failedAnswer && !failedAnswer.refused) await answer(failedAnswer.answers);
    else if (taskId) {
      setFailedAnswer(null);
      await load(taskId);
    }
  }, [failedBuild, failedAnswer, build, answer, taskId, load]);

  return {
    plan,
    straightDecision,
    loading,
    busy,
    progress,
    error,
    plannerOff,
    buildFailed: failedBuild !== null,
    answer,
    adjust,
    retryPlanning,
    answerFromComposer,
    notes,
    build,
    chooseSite,
    confirmBrand,
    retry,
  };
}
