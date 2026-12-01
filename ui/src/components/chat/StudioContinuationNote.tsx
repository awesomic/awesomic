import { RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import type { AgentInterruptReason } from "../../api/agent-session";

/** What the note says, per cut Studio continued after. */
const CONTINUATION_NOTE_TEXT: Readonly<Record<AgentInterruptReason, string>> = {
  worker_restart: "Studio continued your request after an update",
  project_vm_session_limit: "Studio continued your request on a fresh project computer",
  unknown: "Studio continued your request",
};

/**
 * Stands in for the user row Studio wrote to continue a reply it cut off (a
 * release, or the project computer restarting at its session limit). The
 * person never typed it, so it reads as a small Studio note instead of their
 * own message bubble.
 */
export function StudioContinuationNote({ cut }: { cut: AgentInterruptReason }): ReactElement {
  return (
    <div
      data-testid="studio-continuation-note"
      role="note"
      className="inline-flex max-w-4/5 items-center gap-1.5 rounded-md bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <RefreshCw className="size-3 shrink-0" aria-hidden />
      <span>{CONTINUATION_NOTE_TEXT[cut]}</span>
    </div>
  );
}
