import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ASSIGNEE_NOT_PREFERRED, humanMoveRefusal } from "@/api/human-task";
import type { PreferredTalent } from "@/api/preferred-talents";
import type { Project } from "@/api/projects";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { usePreferredTalents } from "@/hooks/use-preferred-talents";
import { useTeammates } from "@/hooks/use-teammates";
import { defaultTeammatePick, teammatePickAccess } from "@/lib/teammate-roster";
import { useAuthStore } from "@/stores/auth-store";
import { useTalentProjectSelection } from "./use-talent-project-selection";

const NO_TALENTS: readonly PreferredTalent[] = [];

/**
 * The new-task composer's Agent/Human mode: who is responsible and which project a Human brief can
 * use (`useTalentProjectSelection`, forwarded as a whole), who the brief is assigned to (Best match
 * or one of the client's past talents, or a teammate on the client's own team), and the send rule.
 * `onResponsibilityChange` lets the page mirror the mode; the composer stays its only owner. It
 * hears the initial choice and every subsequent switch, and nothing else.
 */
export function useComposerTalentMode(
  selection: Omit<
    Parameters<typeof useTalentProjectSelection>[0],
    "canSendTalentTasks" | "hasTeammates" | "teammatePicked" | "expertChosen"
  > & {
    initialPreferredTalentId?: string | null;
    initialTeammateId?: string | null;
    /** A link that names a task type (a Match Now link) starts on the vetted expert, never an auto-picked teammate. */
    initialExpertChosen?: boolean;
    /** A held pack is spent on the vetted expert, so no teammate is picked for the person unasked. */
    skipTeammatePreselect?: boolean;
  },
  onResponsibilityChange?: (value: TaskResponsibility) => void,
) {
  // The seat on the team's Marketplace connection decides whether a Talent task can be sent; the
  // worker enforces the same rule, so the composer never offers a send the server would refuse.
  const canSendTalentTasks = useAuthStore((state) => state.user?.canSendTalentTasks === true);
  // A teammate needs no Marketplace seat: the task stays in Studio, assigned to them (or to the viewer).
  const selectedProject = selection.selectedProject;
  const selectedProjectId = selectedProject?.id ?? null;
  const roster = useTeammates(selectedProjectId);
  const { teammates, viewerCanAddToProject } = roster;
  // The roster's access fields describe the selected project, not one it is still replacing.
  const rosterCurrent = selectedProjectId !== null && roster.status === "ready";
  // "none" while no project is selected: there is no access to check yet.
  const rosterStatus = selectedProjectId === null ? "none" : roster.status;
  const retryRoster = roster.retry;
  // A teammate handed in with the composer (?teammateId=) counts as a hand pick.
  const [pickedTeammateId, setPickedTeammateId] = useState<string | null>(selection.initialTeammateId ?? null);
  // The pick came from the preselect rule, not a hand pick, so a project switch may replace it.
  const [autoPicked, setAutoPicked] = useState(false);
  // A pick that left the roster is no pick at all. The roster never empties while it refetches.
  const teammate = teammates.find((member) => member.id === pickedTeammateId) ?? null;
  const teammateId = teammate?.id ?? null;
  // The vetted expert or a preferred talent was picked by hand. A team with a talent plan starts on the expert anyway;
  // a team without one starts on nothing, so this is what turns the expert on there.
  const [expertChosen, setExpertChosen] = useState(
    Boolean(selection.initialPreferredTalentId) || selection.initialExpertChosen === true,
  );
  const {
    responsibility,
    talentAvailable,
    humanMatchEnabled,
    talentSwitchLocked,
    talentSendBlocked,
    talentPlanMissing,
    expertPicked,
    expertNeedsPlan,
    linkedProject,
    changeResponsibility,
    moveToLinkedProject,
  } = useTalentProjectSelection({
    ...selection,
    canSendTalentTasks,
    hasTeammates: teammates.some((member) => !member.isViewer),
    teammatePicked: teammateId !== null,
    expertChosen,
  });
  // A handed-in teammate who is not on the project's roster is no pick: drop it once the roster is
  // read, so the last-assignee preselect below can run. A hand pick made here is never dropped.
  const initialTeammateId = selection.initialTeammateId ?? null;
  useEffect(() => {
    if (initialTeammateId === null || pickedTeammateId !== initialTeammateId) return;
    if (!rosterCurrent || !roster.fresh) return;
    if (!teammates.some((member) => member.id === initialTeammateId)) setPickedTeammateId(null);
  }, [initialTeammateId, pickedTeammateId, rosterCurrent, roster.fresh, teammates]);
  // Human mode starts on whoever the viewer assigned last in this project, read fresh from the server.
  // A project switch replaces an automatic pick with that project's last assignee; a hand pick (a
  // teammate, the expert or a talent) is never replaced.
  const preselectedForRef = useRef<string | null>(null);
  const autoPickProjectRef = useRef<string | null>(null);
  // An automatic pick belongs to the project it was made for: on a switch it is cleared at once, so it is
  // never sent (or given access) against the new project before that project's own preselect runs.
  useEffect(() => {
    if (!autoPicked || autoPickProjectRef.current === selectedProjectId) return;
    setPickedTeammateId(null);
    setAutoPicked(false);
  }, [autoPicked, selectedProjectId]);
  useEffect(() => {
    if (responsibility !== "human") {
      preselectedForRef.current = null;
      return;
    }
    // A pack that arrived after the automatic pick keeps the vetted expert: drop the pick we made.
    if (selection.skipTeammatePreselect) {
      if (autoPicked) {
        setPickedTeammateId(null);
        setAutoPicked(false);
      }
      preselectedForRef.current = null;
      return;
    }
    if (!rosterCurrent || !roster.fresh || expertChosen) return;
    if (pickedTeammateId !== null && !autoPicked) return;
    if (preselectedForRef.current === selectedProjectId) return;
    preselectedForRef.current = selectedProjectId;
    const pick = defaultTeammatePick(teammates);
    if (pick) {
      autoPickProjectRef.current = selectedProjectId;
      setPickedTeammateId(pick.id);
      setAutoPicked(true);
    }
  }, [
    responsibility,
    rosterCurrent,
    roster.fresh,
    pickedTeammateId,
    autoPicked,
    expertChosen,
    selection.skipTeammatePreselect,
    selectedProjectId,
    teammates,
  ]);
  // Human mode has someone to pick: the vetted expert or a talent while Talent is offered, or anyone on the read
  // roster, the viewer included, so a solo team can assign the task to itself. Every assignee picker — the desktop
  // toolbar, the inline phone row and the phone settings card — reads this one rule.
  const assigneePickerAvailable = talentAvailable || (rosterStatus === "ready" && teammates.length > 0);
  // A pick outside the project: a project owner adds them on send, anyone else is told why Send waits.
  const pickAccess =
    teammate && rosterCurrent ? teammatePickAccess(teammate, viewerCanAddToProject, selectedProject?.name ?? "") : null;
  const addTeammateToProject = pickAccess?.kind === "will-add";
  const teammateBlockedReason = pickAccess?.kind === "blocked" ? pickAccess.reason : null;
  // Read through a ref so a caller's inline arrow never re-reports an unchanged mode.
  const onResponsibilityChangeRef = useRef(onResponsibilityChange);
  onResponsibilityChangeRef.current = onResponsibilityChange;
  useEffect(() => {
    onResponsibilityChangeRef.current?.(responsibility);
  }, [responsibility]);
  // Read once Human is on; any failure leaves Best match as the only choice.
  const preferredTalents = usePreferredTalents(responsibility === "human" && humanMatchEnabled);
  const talents = preferredTalents.data?.talents ?? NO_TALENTS;
  // Null is Best match, and so is a pick that has left the list. Each composer starts on Best match.
  const [pickedTalentId, setPickedTalentId] = useState<string | null>(selection.initialPreferredTalentId ?? null);
  const preferredTalentId = talents.some((talent) => talent.id === pickedTalentId) ? pickedTalentId : null;
  // Forget a pick that left a loaded list, so it never comes back on a later read without the client.
  useEffect(() => {
    if (preferredTalents.isSuccess && pickedTalentId !== preferredTalentId) setPickedTalentId(null);
  }, [preferredTalents.isSuccess, pickedTalentId, preferredTalentId]);
  const { refetch: refetchTalents } = preferredTalents;
  /** True when `error` was the create refusing a talent who left the list: back to Best match, told why. */
  const handleTalentSendError = useCallback(
    (error: unknown) => {
      if (humanMoveRefusal(error)?.reasonCode !== ASSIGNEE_NOT_PREFERRED) return false;
      setPickedTalentId(null);
      void refetchTalents();
      toast.error("That talent isn't available anymore. Pick again or match with a vetted expert.");
      return true;
    },
    [refetchTalents],
  );
  // One assignee at a time: a talent (or Best match, null) and a teammate replace each other.
  // Picking the expert or a talent is what moves the composer to the Marketplace-linked project.
  const setPreferredTalentId = useCallback(
    (id: string | null) => {
      setPickedTeammateId(null);
      setPickedTalentId(id);
      setExpertChosen(true);
      moveToLinkedProject();
    },
    [moveToLinkedProject],
  );
  // A talent handed in with the composer (?talentId=, a Match Now link) is a hand pick: it moves to the
  // linked project like one, once the selection has settled and the list kept the talent.
  const handedInTalentId = selection.initialPreferredTalentId ?? null;
  const handedInTalentSettledRef = useRef(handedInTalentId === null);
  useEffect(() => {
    if (handedInTalentSettledRef.current || responsibility !== "human") return;
    if (!linkedProject || !selectedProject || !preferredTalents.isSuccess) return;
    handedInTalentSettledRef.current = true;
    if (preferredTalentId === handedInTalentId) moveToLinkedProject();
  }, [
    responsibility,
    linkedProject,
    selectedProject,
    preferredTalents.isSuccess,
    preferredTalentId,
    handedInTalentId,
    moveToLinkedProject,
  ]);
  const pickTeammate = useCallback((id: string) => {
    setPickedTalentId(null);
    setExpertChosen(false);
    setPickedTeammateId(id);
    setAutoPicked(false);
  }, []);
  // A teammate task needs only a project. A Human brief reaches a talent only through the Marketplace project linked to its Studio project,
  // and only from an account that has a seat of its own on that connection. Nothing picked yet sends nothing.
  const talentSendReady = useCallback(
    (project: Pick<Project, "marketplaceProjectId"> | null) =>
      responsibility !== "human" ||
      (teammateId !== null
        ? pickAccess !== null && pickAccess.kind !== "blocked"
        : talentAvailable && expertPicked && Boolean(project?.marketplaceProjectId) && canSendTalentTasks),
    [responsibility, talentAvailable, teammateId, pickAccess, expertPicked, canSendTalentTasks],
  );

  // One stable object, so the composer can memoize on it as a whole.
  return useMemo(
    () => ({
      responsibility,
      talentAvailable,
      assigneePickerAvailable,
      talentSwitchLocked,
      talentSendBlocked,
      talentPlanMissing,
      expertPicked,
      expertNeedsPlan,
      linkedProject,
      changeResponsibility,
      humanMatchEnabled,
      talents,
      preferredTalentId,
      setPreferredTalentId,
      teammates,
      teammate,
      teammateId,
      pickTeammate,
      viewerCanAddToProject,
      rosterCurrent,
      rosterStatus,
      retryRoster,
      addTeammateToProject,
      teammateBlockedReason,
      handleTalentSendError,
      talentSendReady,
      canSendTalentTasks,
    }),
    [
      responsibility,
      talentAvailable,
      assigneePickerAvailable,
      talentSwitchLocked,
      talentSendBlocked,
      talentPlanMissing,
      expertPicked,
      expertNeedsPlan,
      linkedProject,
      changeResponsibility,
      humanMatchEnabled,
      talents,
      preferredTalentId,
      setPreferredTalentId,
      teammates,
      teammate,
      teammateId,
      pickTeammate,
      viewerCanAddToProject,
      rosterCurrent,
      rosterStatus,
      retryRoster,
      addTeammateToProject,
      teammateBlockedReason,
      handleTalentSendError,
      talentSendReady,
      canSendTalentTasks,
    ],
  );
}

export type ComposerTalentMode = ReturnType<typeof useComposerTalentMode>;
