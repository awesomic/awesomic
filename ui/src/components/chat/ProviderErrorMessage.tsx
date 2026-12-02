import type { ReactElement } from "react";
import { Link } from "react-router-dom";
import { displayPaths } from "../../lib/display-paths";
import { formatLocalClock } from "../../lib/local-time";
import { type ProviderErrorInput, providerErrorPresentation, studioErrorNotice } from "../../lib/provider-error-copy";
import { Button } from "../ui";
import { ASSISTANT_PROSE_CLASS } from "./chat-message-parts";

export function ProviderErrorMessage({
  payload,
  createdAt,
}: {
  payload: ProviderErrorInput;
  createdAt: string;
}): ReactElement | null {
  const notice = studioErrorNotice(payload);
  if (notice) {
    return (
      <div
        className="rounded-md border border-warning/30 bg-warning/10 p-3 text-sm"
        role="alert"
        data-testid="provider-error-message"
      >
        <p className="font-medium text-foreground">{notice.title}</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{displayPaths(notice.body)}</p>
        {notice.settingsHref ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button asChild size="sm">
              <Link to={notice.settingsHref}>Manage in Models settings</Link>
            </Button>
          </div>
        ) : null}
      </div>
    );
  }
  const presentation = providerErrorPresentation(payload);
  if (!presentation) return null;
  return (
    <div className="group flex min-w-0 flex-col items-start gap-1" data-testid="provider-error-message">
      <div className="flex items-center gap-2 text-studio-chat-meta text-text-muted">
        <span className="font-medium text-muted-foreground">{presentation.providerLabel}</span>
        <span>{formatLocalClock(createdAt)}</span>
      </div>
      <div className={ASSISTANT_PROSE_CLASS}>
        <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground phone:text-base">
          {displayPaths(presentation.message)}
        </p>
      </div>
    </div>
  );
}
