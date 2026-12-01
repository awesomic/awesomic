import type { ReactElement } from "react";

import { ALL_COST_SIGNS, getArchetypeMeta, getCostMeta, type ModelHint } from "../../lib/model-hints";
import { Badge, Tooltip, TooltipContent, TooltipTrigger } from "../ui";
import { cn } from "../ui/cn";

export interface ModelHintTagsProps {
  hint: ModelHint;
  /** Extra pricing context (e.g. per-MTok rate) shown only in the hover breakdown. */
  costNote?: string | undefined;
  className?: string | undefined;
}

function CostSigns({ cost }: { cost: ModelHint["cost"] }): ReactElement {
  const { signs, label } = getCostMeta(cost);
  return (
    <span className="text-xs font-medium tracking-tight" role="img" aria-label={label}>
      <span className="text-foreground">{signs}</span>
      <span className="text-muted-foreground/40">{ALL_COST_SIGNS.slice(signs.length)}</span>
    </span>
  );
}

/** Inline archetype + cost tags with a hover breakdown. Callers render "Best for …" separately. */
export function ModelHintTags({ hint, costNote, className }: ModelHintTagsProps): ReactElement {
  const archetype = getArchetypeMeta(hint.archetype);
  const cost = getCostMeta(hint.cost);
  const hasBreakdown = Boolean(hint.intelligence || hint.speed);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("inline-flex w-fit items-center gap-1.5", className)}>
          <Badge variant={archetype.variant} size="sm">
            {archetype.label}
          </Badge>
          <CostSigns cost={hint.cost} />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-60">
        <span className="flex flex-col gap-1 text-left">
          <span className="font-medium">
            {archetype.label} · {cost.signs}
          </span>
          <span className="text-background/80">{archetype.blurb}</span>
          {hasBreakdown && (
            <span className="text-background/80">
              {hint.intelligence && `Intelligence: ${hint.intelligence}`}
              {hint.intelligence && hint.speed && " · "}
              {hint.speed && `Speed: ${hint.speed}`}
            </span>
          )}
          <span className="text-background/80">
            {cost.label}
            {costNote ? ` — ${costNote}` : ""}
          </span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
