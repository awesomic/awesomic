import { X } from "lucide-react";
import { Button } from "@/components/ui";
import { joinNames } from "@/lib/apps-connect";

interface UnfinishedConnectPromptProps {
  unfinished: { toolkit: string; name: string }[];
  busy: boolean;
  onContinue: (toolkits: string[]) => void;
  onDismiss: () => void;
}

/** A sign-in chain the person left half way: "Finish connecting Slack?". */
export function UnfinishedConnectPrompt({ unfinished, busy, onContinue, onDismiss }: UnfinishedConnectPromptProps) {
  if (unfinished.length === 0) return null;
  const names = joinNames(unfinished.map((item) => item.name));
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-muted px-3 py-2.5 text-sm"
    >
      <span className="min-w-0 flex-1">
        <span className="font-medium text-foreground">Finish connecting {names}?</span>{" "}
        <span className="text-muted-foreground">You started signing in but didn't finish.</span>
      </span>
      <Button size="sm" disabled={busy} onClick={() => onContinue(unfinished.map((item) => item.toolkit))}>
        Continue
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label="Not now" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}
