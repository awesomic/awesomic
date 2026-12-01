import { Info, Loader2, TriangleAlert, UserPlus } from "lucide-react";
import { Alert, AlertTitle, Button } from "@/components/ui";
import { teammateAddToProjectHint } from "@/lib/teammate-roster";
import { composerNoticeRowVariants } from "./composer-notice-row";
import type { ComposerTalentMode } from "./use-composer-talent-mode";

/**
 * One quiet row over the composer about the picked person's access to the project: it is still loading,
 * the check failed (with Retry), they will get edit access on send (the viewer owns the project), or Send waits and says why. Nothing
 * when they can edit.
 */
export function TeammateAccessHint({
  talentMode,
  projectName,
}: {
  talentMode: Pick<
    ComposerTalentMode,
    "teammate" | "rosterStatus" | "retryRoster" | "addTeammateToProject" | "teammateBlockedReason"
  >;
  projectName: string | null;
}) {
  const { teammate, rosterStatus, retryRoster, addTeammateToProject, teammateBlockedReason } = talentMode;
  // With no project there is no access to check; the project picker already says what is missing.
  if (rosterStatus === "none") return null;
  const project = projectName ?? "this project";
  // A failed read offers Retry even before anyone is picked: the list it would fill is empty otherwise.
  if (rosterStatus === "error") {
    return (
      <Alert className={composerNoticeRowVariants()} role="status">
        <TriangleAlert className="size-4 shrink-0" />
        <AlertTitle className="min-w-0 flex-1 font-normal">Couldn't check access to {project}.</AlertTitle>
        <Button type="button" size="sm" variant="outline" onClick={retryRoster}>
          Retry
        </Button>
      </Alert>
    );
  }
  if (!teammate) return null;
  // Send waits while the new project's access loads; say so rather than greying it out silently.
  if (rosterStatus === "loading") {
    return (
      <Alert className={composerNoticeRowVariants({ tone: "muted" })} role="status">
        <Loader2 className="size-4 shrink-0 animate-spin" />
        <AlertTitle className="min-w-0 flex-1 truncate font-normal">Checking access to {project}…</AlertTitle>
      </Alert>
    );
  }
  if (teammateBlockedReason) {
    return (
      <Alert className={composerNoticeRowVariants()} role="status">
        <Info className="size-4 shrink-0" />
        <AlertTitle className="min-w-0 flex-1 font-normal">{teammateBlockedReason}</AlertTitle>
      </Alert>
    );
  }
  if (!addTeammateToProject) return null;
  const addHint = teammateAddToProjectHint(teammate, project);
  return (
    <Alert className={composerNoticeRowVariants({ tone: "muted" })} role="status">
      <UserPlus className="size-4 shrink-0" />
      <AlertTitle className="min-w-0 flex-1 truncate font-normal" title={addHint}>
        {addHint}
      </AlertTitle>
    </Alert>
  );
}
