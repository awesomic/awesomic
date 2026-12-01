import type { ReactNode } from "react";
import { openExternalUrl } from "../../lib/desktop-external-links";
import { LINK_TAB_IFRAME_SANDBOX } from "../../lib/external-link-url";
import { Button } from "../ui";
import { KEEP_FRAME_RUNNING_ATTR } from "./hidden-tab-frames";

export function LinkFrame({ url, actions }: { url: string; actions?: ReactNode }) {
  const host = new URL(url).host;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-3 py-2 text-sm">
        <span className="truncate" title={url}>
          {host}
        </span>
        {actions && <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {/* Cross-origin frame restrictions do not reliably fire onError, and
          onLoad can fire for a blocked frame. Keep the escape visible without
          guessing whether the remote site loaded successfully. */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-muted/40 px-3 py-3">
        <p className="text-sm text-muted-foreground">
          Page blank or not working? Some websites don’t allow embedded previews.
        </p>
        <Button className="shrink-0" size="sm" variant="outline" onClick={() => openExternalUrl(url)}>
          Open in browser
        </Button>
      </div>
      <iframe
        title={host}
        className="min-h-0 flex-1 border-0"
        sandbox={LINK_TAB_IFRAME_SANDBOX}
        referrerPolicy="no-referrer"
        src={url}
        // The page may have navigated away from `url`; unloading it while hidden would lose where the user was.
        {...{ [KEEP_FRAME_RUNNING_ATTR]: "" }}
      />
    </div>
  );
}
