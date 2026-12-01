import { useState } from "react";
import { toast } from "sonner";
import { browserLoginRefusal, saveBrowserLogin } from "../../api/browser";
import type { BrowserLoginScope } from "../../lib/browser-contract";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  RadioGroup,
  RadioGroupItem,
} from "../ui";
import { cn } from "../ui/cn";

/** "Everyone in <project> and their agents will be signed in as you on <site>." */
export function shareWarning(projectName: string, site: string): string {
  return `Everyone in ${projectName} and their agents will be signed in as you on ${site}.`;
}

export const SAVE_LOGIN_COPY = {
  failed: "Couldn't reach your browser. Try again.",
  cantShare: "This login can't be shared. Save it for Just me instead.",
} as const;

/**
 * What the dialog says when a save fails, and whether it is final (Save goes
 * away). The server's words show only for refusals it writes for people; a
 * site it cannot pin down is final for Just me, while a share of it can still
 * be saved for Just me instead.
 */
export function saveLoginError(error: unknown, scope: BrowserLoginScope): { message: string; final: boolean } {
  const refusal = browserLoginRefusal(error);
  if (!refusal) return { message: SAVE_LOGIN_COPY.failed, final: false };
  if (refusal.code === "browser_site_unclear")
    return scope === "user"
      ? { message: refusal.message, final: true }
      : { message: SAVE_LOGIN_COPY.cantShare, final: false };
  return { message: refusal.message, final: false };
}

/**
 * "Save login for <site>…": keeps this tab's sign-in in Keychain, for the
 * person alone (default) or shared with the project.
 */
export function SaveLoginDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  canShare,
  tabId,
  site,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  canShare: boolean;
  tabId: string;
  site: string;
}) {
  const [scope, setScope] = useState<BrowserLoginScope>("user");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; final: boolean } | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveBrowserLogin(projectId, tabId, scope);
      toast.success(`Login for ${site} saved to Keychain`);
      onOpenChange(false);
    } catch (caught) {
      setError(saveLoginError(caught, scope));
    } finally {
      setSaving(false);
    }
  };

  const option = (value: BrowserLoginScope, title: string, hint: string, disabled = false) => (
    <label
      className={cn(
        "flex items-start gap-3 rounded-lg border p-3 transition-colors has-[[data-state=checked]]:border-primary/50 has-[[data-state=checked]]:bg-primary/5",
        disabled && "opacity-50",
      )}
    >
      <RadioGroupItem value={value} aria-label={title} disabled={disabled} className="mt-0.5" />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs leading-5 text-muted-foreground">{hint}</span>
      </span>
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Save login for {site}</DialogTitle>
          <DialogDescription>
            Your sign-in stays in Keychain, so you stay signed in after the project's computer sleeps — on any device.
          </DialogDescription>
        </DialogHeader>
        <RadioGroup
          value={scope}
          onValueChange={(value) => {
            // A refusal was about the other choice: the new one gets its own try.
            setError(null);
            setScope(value as BrowserLoginScope);
          }}
          className="gap-2"
        >
          {option("user", "Just me", "Only your browser uses it.")}
          {option(
            "project",
            "This project",
            canShare ? shareWarning(projectName, site) : "Only project editors can share a login.",
            !canShare,
          )}
        </RadioGroup>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {error?.final ? "Close" : "Cancel"}
          </Button>
          {!error?.final && (
            <Button disabled={saving} onClick={save}>
              {saving ? "Saving…" : "Save login"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
