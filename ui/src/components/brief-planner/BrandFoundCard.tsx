import type { ReactElement } from "react";
import { Button } from "@/components/ui";
import { type BrandCardState, type BriefBrandReason, brandSwatches } from "@/lib/brief-planner/brand";
import { ColorSwatches } from "./ColorSwatches";
import { BRIEF_COPY } from "./copy";

/**
 * The brand the planner found (AWE-244).
 *
 * The card shows the name, the logo, the colours and the tagline the lookup
 * found on the client's site, and asks whether to keep it as the team's brand.
 * While the lookup runs it says so; when the site gave nothing usable it says
 * that too — the planner moves on either way.
 *
 * The logo is served from Studio, never from the client's own site: the app
 * does not hotlink the site it looked at.
 */
interface BrandFoundCardProps {
  state: BrandCardState;
  /** Whether a confirmation is in flight. */
  busy?: boolean;
  /** The client pressed "Use this brand". */
  onConfirm: () => void;
}

/** The line the card shows when there is no brand. */
function brandNotFoundCopy(reason: BriefBrandReason): string {
  if (reason === "blocked") return BRIEF_COPY.brandBlocked;
  if (reason === "timeout") return BRIEF_COPY.brandTimeout;
  if (reason === "error") return BRIEF_COPY.brandError;
  return BRIEF_COPY.brandNotFound;
}

export function BrandFoundCard({ state, busy = false, onConfirm }: BrandFoundCardProps): ReactElement | null {
  if (state.kind === "hidden") return null;

  if (state.kind === "looking") {
    return (
      <div role="status" aria-label={BRIEF_COPY.brandLooking} className="rounded-xl border border-border bg-card p-3">
        <p className="text-sm font-medium text-foreground">{BRIEF_COPY.brandLooking}</p>
      </div>
    );
  }

  if (state.kind === "not_found") {
    // The card says what happened: a site that gave nothing usable is not the
    // same as an address the app refused to open.
    const message = brandNotFoundCopy(state.reason);
    return (
      <div role="status" aria-label={message} className="rounded-xl border border-border bg-card p-3">
        <p className="text-sm text-muted-foreground">{message}</p>
      </div>
    );
  }

  const { facts } = state;
  const swatches = brandSwatches(facts);
  const logo = facts.logoUrl;

  return (
    <section aria-label={BRIEF_COPY.brandCard} className="rounded-xl border border-border bg-card p-3">
      <p className="text-sm font-medium text-foreground">
        {state.kind === "saved" ? BRIEF_COPY.brandCard : BRIEF_COPY.brandHeading}
      </p>
      <div className="mt-2 flex items-center gap-3">
        {logo ? (
          <img
            src={logo}
            alt={facts.name}
            className="h-10 w-10 shrink-0 rounded-md border border-border bg-background object-contain"
          />
        ) : null}
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{facts.name}</p>
          {facts.tagline ? <p className="truncate text-sm text-muted-foreground">{facts.tagline}</p> : null}
        </div>
      </div>

      <ColorSwatches colors={swatches} label={BRIEF_COPY.brandColors} className="mt-3" />

      {/* Only a brand that is not the team's yet can be kept. */}
      {state.kind === "found" ? (
        <Button type="button" size="sm" disabled={busy} className="mt-3" onClick={onConfirm}>
          {BRIEF_COPY.brandUse}
        </Button>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">{BRIEF_COPY.brandSaved}</p>
      )}
    </section>
  );
}
