import type { ReactElement } from "react";
import type { BriefSite } from "@/api/brief-planner";
import { Button } from "@/components/ui";
import { siteLabel } from "@/lib/brief-planner/plan";
import { BRIEF_COPY } from "./copy";

/**
 * "Is this your brand's website or a reference?" for a site whose role nobody
 * said yet (#4462). Nothing is looked up and nothing is saved until the client
 * answers; Build and Skip stay available meanwhile, and an unanswered site
 * reaches the build as context whose ownership is unknown.
 */
export function SiteIntentChoice({
  site,
  busy = false,
  onChoose,
}: {
  site: BriefSite;
  busy?: boolean;
  onChoose: (intent: "own" | "reference") => void;
}): ReactElement {
  return (
    <section aria-label={BRIEF_COPY.siteQuestion} className="rounded-xl border border-border bg-card p-3">
      <p className="text-sm font-medium text-foreground">{BRIEF_COPY.siteQuestion}</p>
      <p className="mt-1 truncate text-sm text-muted-foreground">{siteLabel(site.url)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" size="sm" className="rounded-full" disabled={busy} onClick={() => onChoose("own")}>
          {BRIEF_COPY.siteOwn}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="rounded-full"
          disabled={busy}
          onClick={() => onChoose("reference")}
        >
          {BRIEF_COPY.siteReference}
        </Button>
      </div>
    </section>
  );
}
