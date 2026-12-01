import { Loader2 } from "lucide-react";
import { BrowserIcon, DesignMdIcon } from "@/components/icons";
import { Button } from "@/components/ui";

export interface ProjectDesignMdBannerProps {
  canEdit: boolean;
  busy?: boolean;
  /**
   * Active URL-import crawl status. When `running`/`queued`, the banner
   * replaces its CTA row with a thin spinner explaining that brand
   * assets are still importing in the background.
   */
  crawl?: {
    domain: string;
    status: "queued" | "running" | "done" | "failed" | "partial";
    error?: string | null;
  } | null;
  onCreateFromScratch: () => void;
  onCreateFromUrl: () => void;
}

export function ProjectDesignMdBanner({
  canEdit,
  busy = false,
  crawl = null,
  onCreateFromScratch,
  onCreateFromUrl,
}: ProjectDesignMdBannerProps) {
  const importing = crawl?.status === "queued" || crawl?.status === "running";
  const failed = crawl?.status === "failed";

  return (
    <aside
      className="rounded-lg border border-border bg-muted px-3 py-3 shadow-sm"
      aria-label="DESIGN.md recommendation"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-card text-foreground">
            <DesignMdIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">Add a DESIGN.md before generating</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Create one from scratch or generate it from a website link.
            </p>
            {importing && (
              <p
                className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"
                role="status"
                aria-live="polite"
              >
                <Loader2 className="size-3 animate-spin" />
                Importing brand assets from {crawl?.domain}…
              </p>
            )}
            {failed && (
              <p className="mt-2 text-xs text-danger" role="alert">
                Failed to import from {crawl?.domain}
                {crawl?.error ? `: ${crawl.error}` : ""}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" disabled={!canEdit || busy} onClick={onCreateFromScratch}>
            <DesignMdIcon className="mr-2 size-3.5" />
            Create from scratch
          </Button>
          <Button variant="secondary" size="sm" disabled={!canEdit || busy || importing} onClick={onCreateFromUrl}>
            <BrowserIcon className="mr-2 size-3.5" />
            Create from URL
          </Button>
        </div>
      </div>
    </aside>
  );
}
