import { Info, Loader2 } from "lucide-react";
import { Alert, AlertTitle, Button } from "@/components/ui";
import { composerNoticeRowVariants } from "./composer-notice-row";
import type { ComposerTalentMode } from "./use-composer-talent-mode";

export function HumanUnavailableNotice({ talentMode }: { talentMode: ComposerTalentMode }) {
  if (talentMode.responsibility !== "human" || talentMode.talentAvailable || talentMode.teammate) return null;
  if (talentMode.rosterStatus === "loading") {
    return (
      <Alert className={composerNoticeRowVariants({ tone: "muted" })} role="status">
        <Loader2 className="size-4 shrink-0 animate-spin" />
        <AlertTitle className="min-w-0 flex-1 truncate font-normal">Checking Human availability…</AlertTitle>
      </Alert>
    );
  }
  if (talentMode.rosterStatus !== "ready" || talentMode.humanMatchEnabled) return null;
  if (talentMode.teammates.length > 0) {
    return (
      <Alert className={composerNoticeRowVariants()} role="status">
        <Info className="size-4 shrink-0" />
        <AlertTitle className="min-w-0 flex-1 truncate font-normal" title="Choose who should handle this task.">
          Choose who should handle this task.
        </AlertTitle>
      </Alert>
    );
  }
  const message = "Human isn't available for this team — switch to Agent.";
  return (
    <Alert className={composerNoticeRowVariants()} role="status">
      <Info className="size-4 shrink-0" />
      <AlertTitle className="min-w-0 flex-1 truncate font-normal" title={message}>
        {message}
      </AlertTitle>
      <Button type="button" size="sm" variant="outline" onClick={() => talentMode.changeResponsibility("agent")}>
        Switch to Agent
      </Button>
    </Alert>
  );
}
