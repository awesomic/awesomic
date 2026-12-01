import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { inferHumanTaskType } from "@/api/human-task";
import type { TalentTaskType } from "@/api/talent-task-types";
import { useTalentTaskTypes } from "@/hooks/use-talent-task-types";
import { talentPlannerDescriptionFor } from "@/lib/talent-task-type-presentation";
import { type PlannerTrialOffer, plannerCatalog, plannerStartsOnHold, usePlannerTrialOffer } from "./lead-trial";
import { shareBrowserTimezoneOnce } from "./marketplace-timezone";

/** No talent step (#5175): every Planner task goes to the regular matching, or to the composer's own pick. */
export type TalentPlannerStep = "preparing" | "type" | "description";

export interface TalentPlannerState {
  step: TalentPlannerStep;
  /** The client's first message, held here until "Send to matching". */
  prompt: string;
  /** The type inference answered, or the pin / Admin default when it had no confident answer. */
  suggestedTypeId: string | null;
  /** Only a confident inference is marked Suggested; a default or a pin is just pre-selected. */
  suggested: boolean;
  typeId: string | null;
  description: string;
  /** The type the description's template was built for: an unchanged type keeps the client's edits. */
  descriptionTypeId: string | null;
}

const NO_TYPES: readonly TalentTaskType[] = [];

export interface TalentPlannerMode extends TalentPlanner {
  /** The composer runs the planner on Send: the switch is on and the client can order a type. */
  available: boolean;
  catalog: readonly TalentTaskType[];
  /** The buyer's 48h trial offer, read only while a type in the catalog needs a trial (#4973). */
  trial: PlannerTrialOffer;
  /**
   * The task would start On hold (#5177): the last step saves it or upgrades. Always false for a pack,
   * whose prepaid task does not use the plan's capacity.
   */
  startsOnHold: boolean;
}

/** The planner as the composer uses it: only while Planner mode applies, over the orderable catalog. */
export function useTalentPlannerMode({
  enabled,
  pinnedTaskTypeId,
  packTypeSlug = null,
  onSwitchOff,
}: {
  enabled: boolean;
  pinnedTaskTypeId: string | null;
  /** A Black Friday pack's task type: the only type offered, asked about no further, never locked. */
  packTypeSlug?: string | null;
  /** The planner's own inference found the switch off: the request goes on as today's flow. */
  onSwitchOff: () => void;
}): TalentPlannerMode {
  const { data: types, settled } = useTalentTaskTypes(enabled);
  // A client with no plan gets the types a trial or a plan unlocks (#4973): the Planner is theirs too.
  const packType = useMemo(
    () => (packTypeSlug ? (types?.taskTypes.find((type) => type.slug === packTypeSlug) ?? null) : null),
    [types, packTypeSlug],
  );
  // The pack already paid for its type: it is orderable whatever the client's plan, and nothing else is offered.
  const catalog = useMemo(
    () =>
      packTypeSlug ? (packType ? [{ ...packType, requires: null }] : NO_TYPES) : (plannerCatalog(types) ?? NO_TYPES),
    [types, packTypeSlug, packType],
  );
  const trial = usePlannerTrialOffer(catalog.some((type) => type.requires === "trial"));
  // A catalog still loading does not turn the Planner off (it is read again when the type answers);
  // a read that failed or offers no type does, and today's type field stays.
  const available = enabled && (!settled || catalog.length > 0);
  useEffect(() => {
    if (enabled) void shareBrowserTimezoneOnce();
  }, [enabled]);
  const planner = useTalentPlanner({
    catalog,
    catalogSettled: settled,
    pinnedTaskTypeId: packType?.id ?? pinnedTaskTypeId,
    typePinned: packTypeSlug !== null,
    onSwitchOff,
  });
  // Leaving Planner mode (Agent, a teammate) shows the composer again, with the request as written,
  // and drops the answers: coming back starts the questions over.
  // A planner still preparing is left to its own inference: with the switch off it hands the
  // request back to today's flow (`onSwitchOff`) instead of dropping the send.
  const { cancel } = planner;
  const preparing = planner.state?.step === "preparing";
  useEffect(() => {
    if (!available && !preparing) cancel();
  }, [available, preparing, cancel]);
  const state = available ? planner.state : null;
  // A pack's task is prepaid: it never takes a plan slot, so the plan's capacity answer does not apply
  // and Send stays the pack send (`packSend.send`), not Save task / Upgrade plan.
  const startsOnHold = packTypeSlug === null && plannerStartsOnHold(types);
  return { ...planner, state, available, catalog, trial, startsOnHold };
}

export interface TalentPlanner {
  state: TalentPlannerState | null;
  start: (prompt: string) => void;
  chooseType: (typeId: string) => void;
  toDescription: () => void;
  backToType: () => void;
  setDescription: (description: string) => void;
  /** The type is fixed (a pack's): the type question is skipped and Back leaves the planner. */
  typePinned: boolean;
  /** Back to the composer with the request as written. */
  cancel: () => void;
}

/** The chosen type left the catalog: back to the type question, which asks again with no stale pick. */
function withoutLostType(current: TalentPlannerState, catalog: readonly TalentTaskType[]): TalentPlannerState {
  const suggestedKnown = catalog.some((type) => type.id === current.suggestedTypeId);
  return {
    ...current,
    step: "type",
    // A suggestion still orderable is selected again, so the question never claims a pick it lacks.
    typeId: suggestedKnown ? current.suggestedTypeId : null,
    suggestedTypeId: suggestedKnown ? current.suggestedTypeId : null,
    suggested: suggestedKnown && current.suggested,
  };
}

/** The description step, keeping the client's edits while the type is unchanged. */
function withDescription(current: TalentPlannerState, catalog: readonly TalentTaskType[]): TalentPlannerState {
  const type = catalog.find((candidate) => candidate.id === current.typeId);
  if (!type) return current;
  return {
    ...current,
    step: "description",
    description: talentPlannerDescriptionFor(current, type),
    descriptionTypeId: type.id,
  };
}

/**
 * Talent task Planner mode (#5162): the first message is held in the composer while the type is
 * inferred, then the client confirms the type (question 1) and the description built from that
 * type's template (question 2). Nothing exists on the server until "Send to matching".
 */
export function useTalentPlanner({
  catalog,
  catalogSettled = true,
  pinnedTaskTypeId,
  typePinned = false,
  onSwitchOff,
}: {
  catalog: readonly TalentTaskType[];
  typePinned?: boolean;
  /** The catalog read landed (a failed read is no types); while it loads, a type answer waits for it. */
  catalogSettled?: boolean;
  pinnedTaskTypeId: string | null;
  onSwitchOff: () => void;
}): TalentPlanner {
  const [state, setState] = useState<TalentPlannerState | null>(null);
  // The catalog as it is when the type answers, not as it was at Send (it may still have been loading).
  const catalogRef = useRef(catalog);
  const catalogSettledRef = useRef(catalogSettled);
  // A type answer that arrived while the catalog was still loading; settled once the catalog lands.
  const waitingRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    catalogRef.current = catalog;
    catalogSettledRef.current = catalogSettled;
    if (!catalogSettled || !waitingRef.current) return;
    const resume = waitingRef.current;
    waitingRef.current = null;
    resume();
  }, [catalog, catalogSettled]);
  // A cancelled or restarted planner drops a late inference answer.
  const runRef = useRef(0);

  const start = useCallback(
    (prompt: string) => {
      const run = ++runRef.current;
      waitingRef.current = null;
      setState({
        step: "preparing",
        prompt,
        suggestedTypeId: null,
        suggested: false,
        typeId: null,
        description: "",
        descriptionTypeId: null,
      });
      // The request goes on as today's flow: the switch is off, or there is no type to confirm.
      const handBack = () => {
        if (runRef.current !== run) return;
        runRef.current += 1;
        setState(null);
        onSwitchOff();
      };
      const settle = (typeId: string | null, suggested: boolean) => {
        if (runRef.current !== run) return;
        // A catalog still loading is not a catalog without types: the answer waits for it.
        if (!catalogSettledRef.current) {
          waitingRef.current = () => settle(typeId, suggested);
          return;
        }
        const types = catalogRef.current;
        if (types.length === 0) {
          handBack();
          return;
        }
        const known = types.find((type) => type.id === typeId)?.id ?? types[0]?.id ?? null;
        setState((current) => {
          if (!current) return current;
          const answered = {
            ...current,
            step: "type" as const,
            suggestedTypeId: known,
            suggested: suggested && known === typeId,
            typeId: known,
          };
          // A pinned type is not asked: straight to the description built from its template.
          return typePinned ? withDescription(answered, types) : answered;
        });
      };
      inferHumanTaskType({ prompt, pinnedTaskTypeId }).then(
        // A send before the composer knew the switch: with it off, nothing is asked.
        (answer) => (answer.enabled ? settle(answer.taskTypeId, answer.source === "inferred") : handBack()),
        // The worker already falls back on its own; an unreachable worker leaves the pick to the client.
        () => settle(pinnedTaskTypeId, false),
      );
    },
    [pinnedTaskTypeId, typePinned, onSwitchOff],
  );

  const chooseType = useCallback((typeId: string) => {
    setState((current) => (current && current.typeId !== typeId ? { ...current, typeId } : current));
  }, []);

  const toDescription = useCallback(() => {
    setState((current) => {
      if (!current) return current;
      const next = withDescription(current, catalog);
      // A type no longer in the catalog cannot be described: back to the type question.
      return next === current ? withoutLostType(current, catalog) : next;
    });
  }, [catalog]);

  // A settled catalog without the chosen type (it stopped being orderable): the type is asked again.
  const typeLost =
    state !== null &&
    state.step !== "preparing" &&
    state.typeId !== null &&
    catalogSettled &&
    catalog.length > 0 &&
    !catalog.some((type) => type.id === state.typeId);
  useEffect(() => {
    if (typeLost) setState((current) => (current ? withoutLostType(current, catalogRef.current) : current));
  }, [typeLost]);

  const backToType = useCallback(() => {
    setState((current) => (current ? { ...current, step: "type" } : current));
  }, []);

  const setDescription = useCallback((description: string) => {
    setState((current) => (current ? { ...current, description } : current));
  }, []);

  const cancel = useCallback(() => {
    runRef.current += 1;
    setState(null);
  }, []);

  return {
    state,
    start,
    typePinned,
    chooseType,
    toDescription,
    backToType,
    setDescription,
    cancel,
  };
}
