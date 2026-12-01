import { type ReactElement, useState } from "react";
import type { BriefMessagePayload } from "@/api/brief-planner";
import { Button } from "@/components/ui";
import { briefLines } from "@/lib/brief-planner/plan";
import { ColorSwatches } from "./ColorSwatches";
import { BRIEF_COPY } from "./copy";

/** The built brief on the first message, read-only and collapsed until opened (AWE-243). */
export function YourBriefSummary({ brief }: { brief: BriefMessagePayload }): ReactElement {
  const [open, setOpen] = useState(false);
  const lines = briefLines(brief.rounds);

  return (
    <div className="rounded-xl border border-border bg-muted/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{BRIEF_COPY.yourBrief}</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen((value) => !value)}>
          {open ? BRIEF_COPY.hideQuestions : BRIEF_COPY.showQuestions}
        </Button>
      </div>
      {brief.summary ? <p className="mt-1 text-sm text-muted-foreground">{brief.summary}</p> : null}
      {open ? (
        <ul className="mt-2 flex flex-col gap-1">
          {lines.map((line) => (
            <li key={line.key} className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{line.header}:</span> {line.answer}
              <ColorSwatches colors={line.colors ?? []} label={BRIEF_COPY.proposedColors} size="sm" className="mt-1" />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
