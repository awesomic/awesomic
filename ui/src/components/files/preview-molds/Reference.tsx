import { useState } from "react";
import { browserTabsShown, openBrowserUrl } from "@/components/browser/browser-tabs";
import { useContextProjectId } from "@/components/browser/use-context-project-id";
import { LinkGenericIcon } from "@/components/icons";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { openExternalUrl } from "@/lib/desktop-external-links";
import { admitExternalLinkUrl } from "@/lib/external-link-url";

/**
 * Reference preview mold for links (design-2 §8.1). Vertical stack:
 * favicon + title row at the top, OG preview image below when present,
 * domain chip at the bottom. Favicon falls back to the generic link
 * glyph when the host has no `/favicon.ico` (example.com etc.).
 */

export interface ReferenceProps {
  url: string;
  title: string;
  /** Derived domain string (e.g. `pinterest.com`). Shown as a tabular-nums chip. */
  domain: string;
  faviconUrl?: string | null;
  ogImageUrl?: string | null;
  className?: string;
}

function safeHttpUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const { protocol } = new URL(u);
    return protocol === "http:" || protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export function Reference({ url, title, domain, faviconUrl, ogImageUrl, className }: ReferenceProps) {
  const [faviconFailed, setFaviconFailed] = useState(false);
  const safeHref = safeHttpUrl(url) ?? "#";
  const safeFavicon = safeHttpUrl(faviconUrl);
  const safeOgImage = safeHttpUrl(ogImageUrl);
  const showFavicon = Boolean(safeFavicon) && !faviconFailed;
  const projectId = useContextProjectId();

  return (
    <div
      className={cn(
        "group relative flex h-full min-h-[0] flex-col overflow-hidden rounded-md border border-border bg-muted",
        "transition-shadow duration-150 hover:shadow-hover",
        className,
      )}
    >
      <a href={safeHref} target="_blank" rel="noreferrer" className="absolute inset-0" aria-label={title}>
        <span className="sr-only">Open reference</span>
      </a>
      <div className="flex items-start gap-2 px-3 pt-3 pb-2">
        <div className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-card text-muted-foreground">
          {showFavicon ? (
            <img
              src={safeFavicon ?? ""}
              alt=""
              aria-hidden="true"
              className="h-full w-full object-cover"
              draggable={false}
              onError={() => setFaviconFailed(true)}
            />
          ) : (
            <LinkGenericIcon />
          )}
        </div>
        <p className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-tight text-foreground">{title}</p>
      </div>
      {safeOgImage && (
        <div className="relative mx-3 flex-1 overflow-hidden rounded-sm bg-background">
          <img
            src={safeOgImage}
            alt=""
            aria-hidden="true"
            className="h-full w-full object-cover"
            loading="lazy"
            draggable={false}
          />
        </div>
      )}
      <p className="m-3 mt-auto inline-flex w-fit items-center rounded-sm bg-card px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
        {domain}
      </p>
      {admitExternalLinkUrl(url) && (
        <Button
          variant="link"
          size="xs"
          className="relative z-10 mx-3 mb-3 self-start px-0 text-muted-foreground"
          onClick={() => {
            const admitted = admitExternalLinkUrl(url);
            if (!admitted) return;
            // A real browser tab; without a project there is nowhere to run one, so the system browser opens it.
            if (browserTabsShown(projectId)) openBrowserUrl(projectId, admitted);
            else openExternalUrl(admitted);
          }}
        >
          Open in new tab
        </Button>
      )}
    </div>
  );
}
