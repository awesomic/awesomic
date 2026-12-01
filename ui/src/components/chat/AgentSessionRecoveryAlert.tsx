import type { AgentResumeFailure } from "@/providers/AgentSessionProvider";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";

interface RecoveryCopy {
  message: string;
  actionLabel: string;
  /** Studio sessions have no refresh path, so signing in again is the only cure for 401/403. */
  action: "sign_in" | "reload";
}

// A terminated stream can happen in the foreground just as easily as after a
// backgrounded tab, so the copy must not claim to know where the user was.
const resumeFailureCopy: Record<AgentResumeFailure, RecoveryCopy> = {
  auth_expired: {
    message: "Your sign-in expired, so this chat stopped receiving updates. Sign in again to pick it back up.",
    actionLabel: "Sign in again",
    action: "sign_in",
  },
  chat_ended: {
    message: "This chat is no longer available, so it stopped receiving updates.",
    actionLabel: "Reload",
    action: "reload",
  },
  connection_lost: {
    message: "Awesomic lost its connection to this chat and stopped retrying. Reload to see where it got to.",
    actionLabel: "Reload",
    action: "reload",
  },
};

function reloadPage(): void {
  window.location.reload();
}

export function AgentSessionRecoveryAlert({
  failure,
  onReload = reloadPage,
}: {
  failure: AgentResumeFailure | null;
  onReload?: () => void;
}) {
  if (!failure) return null;
  const copy = resumeFailureCopy[failure];

  return (
    <Alert
      variant="accent"
      // `--chat-bar-offset` (MobileChatHeaderBar) lets the alert follow the phone chat bar up as it hides.
      className="sticky top-[calc(var(--chat-bar-offset,0px)+0.5rem)] z-30 transition-[top] duration-200 ease-out motion-reduce:transition-none mx-3 mt-3 border-warning/25 bg-warning/5 px-3 py-2 text-foreground"
    >
      <AlertDescription className="text-foreground">
        <span>{copy.message}</span>
        {copy.action === "sign_in" ? (
          // A full document load drops the stale in-memory session state that
          // a client-side route change would keep.
          <Button asChild size="sm" variant="outline">
            <a href="/login">{copy.actionLabel}</a>
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={onReload}>
            {copy.actionLabel}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
