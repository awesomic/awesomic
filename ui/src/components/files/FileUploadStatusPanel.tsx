import { CheckCircle2, CircleAlert, Loader2, X } from "lucide-react";
import type { ReactElement } from "react";
import type { UploadState } from "../../hooks/use-file-upload";
import { PROJECT_COMPUTER_STARTING_LABEL } from "../../lib/runtime-preparation";
import { Progress } from "../ui/progress";

interface FileUploadStatusPanelProps {
  uploads: Record<string, UploadState>;
  onCancel: (id: string) => void;
  onClearDone: () => void;
  /** The project's computer is starting: a verifying upload waits for it, so say that. */
  computerStarting?: boolean;
}

function isActive(state: UploadState): boolean {
  return state.status === "queued" || state.status === "uploading" || state.status === "processing";
}

function isCancelable(state: UploadState): boolean {
  return state.status === "queued" || state.status === "uploading";
}

function uploadPercent(state: UploadState): number {
  return Math.round(state.progress * 100);
}

function uploadStatusLabel(state: UploadState, computerStarting: boolean): string {
  if (state.status === "queued") return "Preparing…";
  if (state.status === "uploading") return `${uploadPercent(state)}%`;
  // Not "Finishing…" at a bare 100%: the server is still verifying size and
  // checksum and can still reject the file. Naming the phase keeps the display
  // honest for the seconds it takes.
  if (state.status === "processing") return computerStarting ? PROJECT_COMPUTER_STARTING_LABEL : "Verifying file…";
  if (state.status === "done") return "Upload complete";
  return state.error;
}

/**
 * Secondary line under the bar. Present only while genuinely uploading and only
 * once the estimate has earned trust — a paused, retrying, unstable or
 * verifying upload shows nothing rather than a stale number.
 */
function uploadEtaLabel(state: UploadState): string | null {
  return state.status === "uploading" ? (state.etaLabel ?? null) : null;
}

export function FileUploadStatusPanel({
  uploads,
  onCancel,
  onClearDone,
  computerStarting = false,
}: FileUploadStatusPanelProps): ReactElement | null {
  const entries = Object.entries(uploads);
  if (entries.length === 0) return null;

  const activeCount = entries.filter(([, state]) => isActive(state)).length;
  const doneCount = entries.filter(([, state]) => state.status === "done").length;
  const errorCount = entries.filter(([, state]) => state.status === "error").length;
  const sendingCount = entries.filter(([, state]) => state.status === "queued" || state.status === "uploading").length;
  const verifyingCount = entries.filter(([, state]) => state.status === "processing").length;
  // A tray whose bytes are all sent must not still claim to be uploading.
  const heading = sendingCount
    ? `Uploading ${sendingCount} item${sendingCount === 1 ? "" : "s"}`
    : verifyingCount && computerStarting
      ? PROJECT_COMPUTER_STARTING_LABEL
      : verifyingCount
        ? `Verifying ${verifyingCount} item${verifyingCount === 1 ? "" : "s"}`
        : errorCount
          ? `${errorCount} upload${errorCount === 1 ? "" : "s"} failed`
          : `${doneCount} upload${doneCount === 1 ? "" : "s"} complete`;

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label="File uploads"
      className="fixed right-4 bottom-4 left-4 z-50 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg sm:left-auto sm:w-80"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
          {activeCount > 0 ? (
            <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
          ) : errorCount > 0 ? (
            <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
          ) : (
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
          )}
          <span className="truncate">{heading}</span>
        </div>
        {doneCount > 0 && (
          <button
            type="button"
            className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
            aria-label="Clear completed uploads"
            onClick={onClearDone}
          >
            Clear
          </button>
        )}
      </div>

      <ul className="max-h-64 overflow-y-auto">
        {entries.map(([id, state]) => {
          const active = isActive(state);
          const cancelable = isCancelable(state);
          const statusLabel = uploadStatusLabel(state, computerStarting);
          const etaLabel = uploadEtaLabel(state);
          return (
            <li key={id} className="flex items-start gap-2 border-b border-border px-3 py-2.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm" title={state.file.name}>
                    {state.file.name}
                  </span>
                  <span
                    className={
                      state.status === "error"
                        ? "shrink-0 text-xs text-destructive"
                        : "shrink-0 text-xs text-muted-foreground"
                    }
                  >
                    {statusLabel}
                  </span>
                </div>
                {active && (
                  <Progress
                    value={uploadPercent(state)}
                    className="mt-2 h-1"
                    aria-label={`Upload progress for ${state.file.name}`}
                  />
                )}
                {etaLabel && <p className="mt-1 text-xs text-muted-foreground">{etaLabel}</p>}
              </div>
              {state.status !== "processing" && (
                <button
                  type="button"
                  className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={`${cancelable ? "Cancel" : "Dismiss"} upload for ${state.file.name}`}
                  onClick={() => onCancel(id)}
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
