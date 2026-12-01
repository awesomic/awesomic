import { useEffect, useRef, useState } from "react";
import { getMeApi } from "@/api/auth";
import { confirmImport, fetchImportStatus, type ImportProgress } from "@/api/home";
import { Button } from "@/components/ui";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { MARKETPLACE_IMPORT_ENABLED } from "@/lib/hosted-surfaces";
import { useAuthStore } from "@/stores/auth-store";

let dismissedForSession = false;

export function resetHomeImportSessionForTests(): void {
  dismissedForSession = false;
}

function countLabel(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/**
 * Re-read the signed-in user after a background import: it may just have made their Marketplace
 * seat, and the composer reads it from the user. Not `checkSession`, whose loading flag would tear
 * the mounted page down.
 */
async function refreshTalentSeat(): Promise<void> {
  try {
    const { user } = await getMeApi();
    const auth = useAuthStore.getState();
    if (auth.user?.id === user.id) auth.setUser(user);
  } catch {
    // The composer keeps its current answer; the next page that mounts the hook reads again.
  }
}

export function useHomeImport(onDone: () => void) {
  const [status, setStatus] = useState<ImportProgress | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [failureDismissed, setFailureDismissed] = useState(false);
  const [seatRefreshing, setSeatRefreshing] = useState(false);
  const confirmingRef = useRef(false);
  const previousStateRef = useRef<ImportProgress["state"] | null>(null);

  useEffect(() => {
    if (!MARKETPLACE_IMPORT_ENABLED) return;
    let active = true;
    void fetchImportStatus()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        if (next.eligible && next.state === "idle" && !dismissedForSession) setDialogOpen(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (status?.state !== "importing") return;
    let active = true;
    const poll = async () => {
      try {
        const next = await fetchImportStatus();
        if (active) setStatus(next);
      } catch {
        // The visible progress remains honest while the next bounded poll retries.
      }
    };
    void poll();
    const id = window.setInterval(() => void poll(), 1_000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [status?.state]);

  useEffect(() => {
    const previous = previousStateRef.current;
    previousStateRef.current = status?.state ?? null;
    if (status?.state !== "done" || previous === "done") return;
    // A first read is not a finish: the page read its own data on mount, and calling `onDone` here
    // queued a second, identical My Tasks read on every open for an imported team.
    if (previous !== null) onDone();
    // Each page mounts its own hook, so the run may have finished while the person was elsewhere and this
    // hook's first read is already `done`. Re-read the user then too, while a connected team's seat is missing.
    const seatMissing = status.eligible && useAuthStore.getState().user?.canSendTalentTasks !== true;
    if (previous !== "importing" && !seatMissing) return;
    setSeatRefreshing(true);
    void refreshTalentSeat().finally(() => setSeatRefreshing(false));
  }, [onDone, status?.state, status?.eligible]);

  const runImport = async () => {
    setFailureDismissed(false);
    try {
      setStatus(await confirmImport());
    } catch {
      setStatus((current) => (current ? { ...current, state: "failed" } : null));
    }
  };

  const onDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (open) return;
    if (confirmingRef.current) {
      confirmingRef.current = false;
      return;
    }
    dismissedForSession = true;
  };

  return {
    status,
    /** Talent access is still being set up: the import runs, or the seat it made is being read back. */
    settingUpTalent: status?.state === "importing" || seatRefreshing,
    dialogOpen,
    showImportAction: status?.eligible === true && status.state === "idle" && dismissedForSession,
    openDialog: () => setDialogOpen(true),
    onDialogOpenChange,
    confirm: () => {
      confirmingRef.current = true;
      void runImport();
    },
    retry: () => void runImport(),
    failureDismissed,
    dismissFailure: () => setFailureDismissed(true),
  };
}

export function HomeImportDialog(props: ReturnType<typeof useHomeImport>) {
  const status = props.status;
  if (!status?.eligible) return null;
  return (
    <ConfirmDialog
      open={props.dialogOpen}
      onOpenChange={props.onDialogOpenChange}
      title={<span data-testid="home-import-confirm">Show your existing Awesomic projects in {status.teamName}?</span>}
      description={`${countLabel(status.projectCount, "project")} with ${countLabel(status.taskCount, "task")}. Your existing tasks and conversations will appear here, and everyone in ${status.teamName} can see them. Changes stay in sync.`}
      cancelLabel="Not now"
      confirmLabel="Show them"
      onConfirm={props.confirm}
    />
  );
}

export function HomeImportStatus(props: ReturnType<typeof useHomeImport>) {
  const status = props.status;
  if (!status) return null;
  if (status.state === "importing") {
    // A single passive line while the customer's work imports in the background —
    // no overlay, no percentage, no error state. It disappears when the run finishes.
    return (
      <div className="text-xs text-muted-foreground" aria-live="polite">
        We&apos;re setting up your workspace
      </div>
    );
  }
  if (status.state === "failed" && !props.failureDismissed) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        <span className="min-w-0 flex-1">
          {status.done} of {status.total} tasks imported. We couldn't finish importing the rest.
        </span>
        <Button variant="ghost" size="sm" className="text-destructive" onClick={props.retry}>
          Retry
        </Button>
        <Button variant="ghost" size="sm" className="text-destructive" onClick={props.dismissFailure}>
          View imported tasks
        </Button>
      </div>
    );
  }
  return null;
}
