import { MessagesSquare } from "lucide-react";
import type { ReactElement } from "react";
import { Link } from "react-router-dom";

interface AgentPostOrigin {
  chatId: string;
  title: string;
  requestedByName: string | null;
}

/**
 * Marks a reply that is not this chat's own: another chat's agent posted it
 * here at a teammate's request. Links back to the chat it came from; opening
 * that link still goes through the chat's own access check.
 */
export function AgentPostNotice({ origin }: { origin: AgentPostOrigin }): ReactElement {
  return (
    <div
      data-testid="agent-post-notice"
      role="note"
      className="inline-flex max-w-4/5 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <MessagesSquare className="size-3 shrink-0" aria-hidden />
      <span>
        Posted by the agent from{" "}
        <Link
          to={`/tasks/${encodeURIComponent(origin.chatId)}`}
          className="font-medium text-foreground underline-offset-2 hover:underline"
        >
          {origin.title}
        </Link>
      </span>
      {origin.requestedByName ? (
        <span className="text-muted-foreground/80">· at {origin.requestedByName}'s request</span>
      ) : null}
    </div>
  );
}
