import { useEffect, useState } from "react";
import { type AccountDeletionStatus, getAccountDeletionStatusApi } from "@/api/auth";
import { Button } from "@/components/ui";

const NOT_STARTED_POLL_LIMIT = 12;

export function AccountDeletionStatusPage() {
  const [status, setStatus] = useState<AccountDeletionStatus>("in_progress");
  const [statusAmbiguous, setStatusAmbiguous] = useState(false);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let polling = false;
    let notStartedPolls = 0;
    const poll = async () => {
      if (!active || polling) return;
      polling = true;
      if (timer) window.clearTimeout(timer);
      try {
        const result = await getAccountDeletionStatusApi();
        if (!active) return;
        setOffline(false);
        if (result.status === "not_started") {
          notStartedPolls += 1;
          if (notStartedPolls < NOT_STARTED_POLL_LIMIT) {
            setStatus("in_progress");
            setStatusAmbiguous(true);
            timer = window.setTimeout(() => void poll(), 2500);
          } else {
            setStatus("not_started");
            setStatusAmbiguous(false);
          }
        } else {
          notStartedPolls = 0;
          setStatus(result.status);
          setStatusAmbiguous(false);
          if (result.status === "in_progress") timer = window.setTimeout(() => void poll(), 2500);
        }
      } catch {
        if (!active) return;
        setOffline(true);
        timer = window.setTimeout(() => void poll(), 5000);
      } finally {
        polling = false;
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    void poll();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  const complete = status === "complete";
  const notStarted = status === "not_started";
  return (
    <main className="style-mira flex h-app-screen items-center justify-center bg-background px-6 py-10">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-center shadow-sm">
        <h1 className="font-heading text-2xl font-semibold">
          {complete
            ? "Account deleted"
            : notStarted
              ? "Deletion status unavailable"
              : statusAmbiguous
                ? "Checking deletion status"
                : "Deletion in progress"}
        </h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          {complete
            ? "Your personal Studio data has been removed. Shared team work remains with Former teammate attribution."
            : notStarted
              ? "This device could not verify the accepted request. Refresh this page to check again, or contact Awesomic support with the account email."
              : statusAmbiguous
                ? "The request may already be accepted. We’ll keep checking without asking you to sign in again."
                : "We are removing your personal data and checking every cleanup step. You can close the app safely."}
        </p>
        {offline && !complete && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            Connection lost. We’ll keep checking; this does not mean deletion is complete.
          </p>
        )}
        {complete && (
          <Button asChild className="mt-5">
            <a href="/login">Go to sign in</a>
          </Button>
        )}
      </div>
    </main>
  );
}
