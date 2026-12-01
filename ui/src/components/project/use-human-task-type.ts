import { useCallback, useEffect, useRef, useState } from "react";
import { inferHumanTaskType, type TaskTypeInference } from "@/api/human-task";

/** How long the composer waits after the last keystroke before it asks for a type again. */
const TASK_TYPE_INFERENCE_DEBOUNCE_MS = 800;
/**
 * The longest a send waits for a fresh answer. The worker bounds the model call at 3 s but reads the
 * Marketplace catalog first, so the send keeps what the field shows rather than wait on a slow read.
 */
const SEND_WAIT_MS = 4_000;

export interface HumanTaskTypeState {
  /** The Admin switch: null until the first answer, false keeps today's flow with no select. */
  enabled: boolean | null;
  taskTypeId: string | null;
  source: TaskTypeInference["source"] | "chosen";
  /** The client's own pick: no later inference replaces it. */
  choose: (taskTypeId: string) => void;
  /** The type to send with: re-asked when the text changed since the last answer, waiting at most a few seconds. */
  resolveForSend: (prompt: string) => Promise<string | null>;
}

/**
 * The Human composer's task type (#4990): always pre-filled, by the worker's inference from the
 * prompt (debounced while typing), by a /new starter's pin, or by the Admin default; the client can
 * change it, and their pick wins from then on. Every answer is tagged with the request it answers,
 * so a slow reply never overwrites a newer one. The first answer also says whether the Admin switch
 * is on; while it is off the hook asks nothing more and the send keeps today's flow.
 */
export function useHumanTaskType(input: {
  enabled: boolean;
  prompt: string;
  pinnedTaskTypeId: string | null;
  /**
   * Planner mode (#5162) asks for the type itself at Send, so with the switch on nothing is asked
   * while the client types: the first answer only says whether the switch is on.
   */
  askOnce?: boolean;
}): HumanTaskTypeState {
  const { enabled, prompt, pinnedTaskTypeId, askOnce = false } = input;
  const [switchOn, setSwitchOn] = useState<boolean | null>(null);
  const [taskTypeId, setTaskTypeId] = useState<string | null>(null);
  const [source, setSource] = useState<HumanTaskTypeState["source"]>(null);
  const [chosen, setChosen] = useState(false);
  const inferredFor = useRef<string | null>(null);
  const requestId = useRef(0);
  const chosenRef = useRef(false);
  chosenRef.current = chosen;
  // Only the very first request skips the debounce; every later one waits for a pause in typing.
  const askedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const infer = useCallback(
    async (text: string): Promise<TaskTypeInference | null> => {
      const id = ++requestId.current;
      try {
        const answer = await inferHumanTaskType({ prompt: text, pinnedTaskTypeId });
        if (id !== requestId.current) return answer;
        setSwitchOn(answer.enabled);
        if (!chosenRef.current) {
          setTaskTypeId(answer.taskTypeId);
          setSource(answer.source);
          inferredFor.current = text.trim();
        }
        return answer;
      } catch {
        // The worker already falls back on its own; an unreachable worker keeps what the select shows.
        return null;
      }
    },
    [pinnedTaskTypeId],
  );

  // A new pin (a /new starter) starts over: the client's earlier pick no longer wins, and the next
  // answer (the worker returns the pin itself) replaces what the field shows.
  const [pinSeen, setPinSeen] = useState(pinnedTaskTypeId);
  if (pinSeen !== pinnedTaskTypeId) {
    setPinSeen(pinnedTaskTypeId);
    setChosen(false);
    inferredFor.current = null;
  }

  useEffect(() => {
    // With the switch off the first answer is the last request: no field, nothing more to ask.
    if (!enabled || chosen || switchOn === false || (askOnce && switchOn === true)) return;
    if (inferredFor.current === prompt.trim()) return;
    // The first read answers at once (it tells whether the switch is on); later ones wait for a pause,
    // also while the first is still in flight.
    const delay = askedRef.current ? TASK_TYPE_INFERENCE_DEBOUNCE_MS : 0;
    const timer = setTimeout(() => {
      timerRef.current = null;
      askedRef.current = true;
      void infer(prompt);
    }, delay);
    timerRef.current = timer;
    return () => clearTimeout(timer);
  }, [enabled, chosen, prompt, infer, switchOn, askOnce]);

  const choose = useCallback((next: string) => {
    setChosen(true);
    setTaskTypeId(next);
    setSource("chosen");
  }, []);

  const resolveForSend = useCallback(
    async (text: string): Promise<string | null> => {
      // The send asks itself when it must; a queued keystroke read would only repeat it after the send.
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      if (!enabled || switchOn === false) return null;
      if (chosenRef.current || inferredFor.current === text.trim()) return switchOn ? taskTypeId : null;
      askedRef.current = true;
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        infer(text),
        new Promise<null>((resolve) => {
          waitTimer = setTimeout(() => resolve(null), SEND_WAIT_MS);
        }),
      ]).finally(() => clearTimeout(waitTimer));
      if (!answer) {
        // Settled for this text: a retry of the same send resolves the same type (so the same create
        // key), and a late answer is dropped instead of showing a type the brief was not sent with.
        requestId.current += 1;
        inferredFor.current = text.trim();
        return switchOn ? taskTypeId : null;
      }
      return answer.enabled ? (chosenRef.current ? taskTypeId : answer.taskTypeId) : null;
    },
    [enabled, infer, switchOn, taskTypeId],
  );

  return { enabled: enabled ? switchOn : false, taskTypeId, source, choose, resolveForSend };
}
