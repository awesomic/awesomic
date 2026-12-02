import { Copy } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { getTeamMembers } from "@/api/teams";
import { copyWithToast } from "@/components/shared/copy-toast";
import { Button, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui";
import { personLabel } from "@/lib/display-email";
import { MODELS_SETTINGS_PATH } from "@/lib/settings-nav";
import { PathStrip, PinnedPrompt } from "./connect-model-parts";

/**
 * A member's first Send on a Studio with no model: only an admin can connect one, so say who to
 * ask and hand over the exact link. The prompt stays in the composer for when it's ready.
 */
export function AskAdminStep({ prompt }: { prompt: string }): ReactElement {
  const [owner, setOwner] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getTeamMembers()
      .then(({ members }) => {
        const found = members.find((member) => member.role === "owner");
        if (active && found) setOwner(personLabel(found, "Your team owner"));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const link = `${window.location.origin}${MODELS_SETTINGS_PATH}`;
  return (
    <>
      <DialogHeader>
        <PathStrip stage={2} />
        <DialogTitle className="text-xl!">Ask an admin for AI</DialogTitle>
        <DialogDescription>This Studio has no AI model connected yet. Your prompt waits right here.</DialogDescription>
      </DialogHeader>
      <PinnedPrompt prompt={prompt} />
      <p className="text-sm">
        {owner ? <span className="font-medium">{owner}</span> : "An admin"} can connect one in Settings → Models. It
        takes about 30 seconds.
      </p>
      <DialogFooter>
        <Button variant="outline" onClick={() => void copyWithToast(link, "Link copied. Send it to your admin.")}>
          <Copy /> Copy link for your admin
        </Button>
      </DialogFooter>
    </>
  );
}
