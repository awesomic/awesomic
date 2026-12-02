import { useEditableProjects } from "@/hooks/use-editable-projects";
import { useMentionableTeammates } from "@/hooks/use-teammates";
import { TALENT_MODE_AVAILABLE } from "@/lib/hosted-surfaces";
import { useHumanMatchEnabled } from "@/lib/human-match";
import { isNativeShell } from "@/lib/runtime-platform";
import { useAuthStore } from "@/stores/auth-store";
import { talentOffered } from "./use-talent-project-selection";

/**
 * Whether the phone new-chat composer opened on `projectId` shows its Agent/Human chip to this viewer,
 * by that composer's own rule (`talentOffered`) over the same inputs: the team roster (the server lists
 * the same members with or without a project; this is the shared read the "@" menu already makes), the
 * editable projects with the one in view, Human match and this account's Marketplace seat. A chat's
 * composer row is sized on the new-chat row (`newChatRowTrackRem`), so its controls read the same size
 * as there whether or not the chip is shown.
 */
export function useResponsibilitySwitchShown(projectId: string | null): boolean {
  const hasTeammates = useMentionableTeammates().length > 0;
  const humanMatchEnabled = useHumanMatchEnabled();
  const canSendTalentTasks = useAuthStore((state) => state.user?.canSendTalentTasks === true);
  const hasLinkedProject = useEditableProjects(projectId).some((project) => Boolean(project.marketplaceProjectId));
  return (
    TALENT_MODE_AVAILABLE &&
    talentOffered({
      hasTeammates,
      humanMatchEnabled,
      nativeShell: isNativeShell(),
      hasLinkedProject,
      canSendTalentTasks,
    })
  );
}
