import { useCallback, useMemo, useState } from "react";
import type { Project } from "@/api/projects";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { useHumanMatchEnabled } from "@/lib/human-match";
import { isNativeShell } from "@/lib/runtime-platform";

/**
 * Whether Human is offered at all: the one rule behind the composer's Agent/Human switch. The store apps (iOS and
 * Android, both behind the native shell handshake) sell nothing, like every other billing gate on `isNativeShell()`,
 * so they offer the Marketplace Talent only to a team that already has it set up: a linked project and this account's
 * own seat. In the browser and desktop app, a team without it sees the "talent plan" guidance.
 * A task handed to a teammate is free and never leaves Studio, so that gate does not apply to it: Human mode stays
 * open on every platform whenever the team has someone else on it.
 */
export function talentOffered({
  hasTeammates,
  humanMatchEnabled,
  nativeShell,
  hasLinkedProject,
  canSendTalentTasks,
}: {
  hasTeammates: boolean;
  humanMatchEnabled: boolean;
  nativeShell: boolean;
  hasLinkedProject: boolean;
  canSendTalentTasks: boolean;
}): boolean {
  return hasTeammates || (humanMatchEnabled && (!nativeShell || (hasLinkedProject && canSendTalentTasks)));
}

/**
 * Who does the task, and which project a talent task can be sent from. Talent is offered whenever the team has it
 * on; in the iOS and Android apps, only once the team has it set up. A talent task reaches a talent through the Marketplace
 * project linked to its Studio project, so picking the vetted expert (`moveToLinkedProject`) moves an unlinked
 * selection to the linked Default Project (`linkedProject`) when there is one. Switching to Human keeps the current
 * project, since a teammate takes the task right there; only a team with nobody else to assign to, where the expert is
 * the one choice, moves on the switch. While Talent is picked for an unlinked project, `talentSendBlocked`
 * tells the composer to explain what is missing instead of sending.
 * A linked project is not enough: the sender needs a Marketplace seat of their own on that connection, which is the
 * rule the worker enforces, so the composer never offers a send the server would refuse.
 *
 * A task assigned to a teammate needs none of that: Human mode is also offered whenever the team has
 * someone else on it, and a picked teammate never shows the Marketplace guidance.
 *
 * A team without a talent plan (no linked project, `talentPlanMissing`) starts Human with no expert selected when
 * another teammate is available; a recently assigned teammate may be preselected. The vetted expert stays as an upgrade: picking it sets
 * `expertNeedsPlan`, and the composer explains the plan instead of sending when Human match is enabled.
 * An initial Human choice from the URL is preserved even when unavailable; availability blocks sending, not the choice.
 */
export function useTalentProjectSelection({
  editableProjects,
  selectedProject,
  projectSelectionLocked,
  setSelectedProjectId,
  canSendTalentTasks,
  hasTeammates,
  teammatePicked,
  expertChosen,
  talentSettingUp,
  initialResponsibility = "agent",
}: {
  initialResponsibility?: TaskResponsibility;
  editableProjects: readonly Project[];
  selectedProject: Project | null;
  /** Attachments already uploaded pin the selected project. */
  projectSelectionLocked: boolean;
  setSelectedProjectId: (projectId: string) => void;
  /** Whether this account has a Marketplace seat on the team's connection, so it may send a talent task. */
  canSendTalentTasks: boolean;
  /** The team has someone besides the viewer to assign a task to. */
  hasTeammates: boolean;
  /** The Human task goes to a teammate, not through the Marketplace. */
  teammatePicked: boolean;
  /** The person picked the vetted expert or a preferred talent; with a talent plan the expert is the default anyway. */
  expertChosen: boolean;
  /** The signup import is still setting up the team's Marketplace account, so a missing link is not a missing plan yet. */
  talentSettingUp: boolean;
}) {
  const humanMatchEnabled = useHumanMatchEnabled();
  const [responsibility, setResponsibility] = useState<TaskResponsibility>(initialResponsibility);
  const linkedProjects = useMemo(
    () => editableProjects.filter((project) => Boolean(project.marketplaceProjectId)),
    [editableProjects],
  );
  const linkedProject = linkedProjects.find((project) => project.kind === "inbox") ?? linkedProjects[0] ?? null;
  const talentAvailable = talentOffered({
    hasTeammates,
    humanMatchEnabled,
    nativeShell: isNativeShell(),
    hasLinkedProject: linkedProject !== null,
    canSendTalentTasks,
  });
  // Attachments pin an unlinked project while a linked one exists, so the switch stays on Agent until they are
  // removed or the project changes. With no linked project anywhere, Talent stays open and shows the guidance.
  const talentSwitchLocked =
    responsibility === "agent" &&
    projectSelectionLocked &&
    !selectedProject?.marketplaceProjectId &&
    linkedProjects.length > 0;
  // The UI reads "the team has a talent plan" as "some editable project is linked to the Marketplace". While the
  // signup import is still setting that up, the team is not offered a plan it is about to have.
  const talentPlanMissing = humanMatchEnabled && linkedProject === null && !talentSettingUp;
  // Without Human match only teammates are offered. With a plan (or one being set up) the vetted expert is the default
  // pick; without one it must be picked, so a no-plan team starts on nothing and Send waits for a teammate. A team with
  // nobody else to pick starts on the expert when Human match is enabled. An account
  // without its own Marketplace seat cannot send to the expert, so it starts on a teammate like a no-plan team does,
  // and the seat warning shows only once the expert is picked by hand.
  const expertIsDefault = !talentPlanMissing && (canSendTalentTasks || talentSettingUp);
  const expertPicked = humanMatchEnabled && !teammatePicked && (expertChosen || expertIsDefault || !hasTeammates);
  const talentSendBlocked =
    responsibility === "human" &&
    expertPicked &&
    linkedProject !== null &&
    (!selectedProject?.marketplaceProjectId || !canSendTalentTasks);
  // No linked project yet: the guidance row explains the plan, or that it is still being set up.
  const expertNeedsPlan = responsibility === "human" && expertPicked && linkedProject === null;

  // The vetted expert reaches a talent only through a linked project; a teammate task stays in the chosen one.
  const moveToLinkedProject = useCallback(() => {
    if (!humanMatchEnabled || projectSelectionLocked || selectedProject?.marketplaceProjectId) return;
    if (linkedProject) setSelectedProjectId(linkedProject.id);
  }, [humanMatchEnabled, linkedProject, projectSelectionLocked, selectedProject, setSelectedProjectId]);

  const changeResponsibility = useCallback(
    (next: TaskResponsibility) => {
      if (next === "human" && (!talentAvailable || talentSwitchLocked)) return;
      setResponsibility(next);
      if (next === "human" && !hasTeammates) moveToLinkedProject();
    },
    [hasTeammates, moveToLinkedProject, talentAvailable, talentSwitchLocked],
  );

  return {
    responsibility,
    talentAvailable,
    humanMatchEnabled,
    talentSwitchLocked,
    talentSendBlocked,
    talentPlanMissing,
    expertPicked,
    expertNeedsPlan,
    canSendTalentTasks,
    linkedProject,
    changeResponsibility,
    moveToLinkedProject,
  };
}
