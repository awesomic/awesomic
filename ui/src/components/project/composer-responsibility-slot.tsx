import type { ReactNode } from "react";
import { ResponsibilitySegmentedControl } from "@/components/project/responsibility-segmented-control";
import { HumanTalentSelector } from "@/components/task-settings/HumanTalentSelector";
import type { ComposerTalentMode } from "./use-composer-talent-mode";

/**
 * The composer toolbar's Agent/Human run, shared by the desktop toolbar and the mobile settings
 * row: the switch, the project selector, then the mode's control — the caller's Agent control or
 * the "Assign to" picker — faded in whenever the mode changes.
 */
export function ComposerResponsibilitySlot({
  talentMode,
  showSwitch,
  projectSelector,
  agentControl,
  submitting,
  creatingBusy,
  projectName,
}: {
  talentMode: ComposerTalentMode;
  /** The switch is offered only when Talent is available and the prompt is not a Trend copy. */
  showSwitch: boolean;
  projectSelector: ReactNode;
  agentControl: ReactNode;
  submitting: boolean;
  creatingBusy: boolean;
  /** The selected project, which names the picker's "In <project>" section. */
  projectName: string | null;
}) {
  const { responsibility } = talentMode;
  return (
    <>
      {showSwitch ? (
        <ResponsibilitySegmentedControl
          value={responsibility}
          onChange={talentMode.changeResponsibility}
          disabled={submitting || talentMode.talentSwitchLocked}
        />
      ) : null}
      {projectSelector}
      <div key={responsibility} className="animate-in fade-in-0 slide-in-from-left-1 duration-150">
        {responsibility === "agent" ? (
          agentControl
        ) : talentMode.assigneePickerAvailable ? (
          <HumanTalentSelector
            talents={talentMode.talents}
            assigneeId={talentMode.preferredTalentId}
            onChange={talentMode.setPreferredTalentId}
            bestMatchAvailable={talentMode.humanMatchEnabled}
            expertPicked={talentMode.expertPicked}
            talentPlanMissing={talentMode.talentPlanMissing}
            teammates={talentMode.teammates}
            teammateId={talentMode.teammateId}
            onTeammateChange={talentMode.pickTeammate}
            projectName={projectName}
            viewerCanAddToProject={talentMode.viewerCanAddToProject}
            projectAccessKnown={talentMode.rosterCurrent}
            disabled={submitting || creatingBusy}
            compact
          />
        ) : null}
      </div>
    </>
  );
}
