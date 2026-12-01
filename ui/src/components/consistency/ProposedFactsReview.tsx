/**
 * ProposedFactsReview — list of `consistency_profile_facts` rows with
 * status='proposed' that the user can approve / reject.
 *
 * Spec §2.6: only `active` facts ship into ProjectContext for subsequent
 * runs, so this list is the gate. Approve flips status to `active` (and
 * supersedes the prior active fact in the same slot inside a single backend
 * tx), reject to `rejected`. Manual entry / replace UI is v2.
 *
 * Wires PATCH /api/consistency-facts/:id via the `useReviewFact` hook by
 * default. Parents may override `onApprove`/`onReject` (e.g. tests, optimistic
 * UIs) — when overrides are present the hook is bypassed.
 */

import { CheckIcon, XMarkIcon } from "../icons";
import { Badge, Button } from "../ui";
import { factCategoryLabel, factStatusBadgeVariant } from "./labels";
import type { ProposedFact } from "./types";
import { useReviewFact } from "./use-consistency-mutations";

interface Props {
  facts: ProposedFact[];
  /** Override the built-in PATCH call (tests, optimistic UI, batched undo). */
  onApprove?: (factId: string) => void;
  /** Override the built-in PATCH call. */
  onReject?: (factId: string) => void;
  /** Called after a successful review so the parent can refetch + re-render. */
  onReviewed?: (factId: string, status: "active" | "rejected") => void;
}

export function ProposedFactsReview({ facts, onApprove, onReject, onReviewed }: Props) {
  const { state, reviewFact } = useReviewFact();

  if (facts.length === 0) {
    return (
      <p className="text-xs text-muted-foreground italic">
        No proposed facts. Agents and users will surface them here.
      </p>
    );
  }

  const handleApprove = async (factId: string) => {
    if (onApprove) {
      onApprove(factId);
      return;
    }
    const fact = await reviewFact(factId, "active");
    if (fact) onReviewed?.(factId, "active");
  };

  const handleReject = async (factId: string) => {
    if (onReject) {
      onReject(factId);
      return;
    }
    const fact = await reviewFact(factId, "rejected");
    if (fact) onReviewed?.(factId, "rejected");
  };

  return (
    <ul className="flex flex-col gap-3">
      {facts.map((fact) => (
        <FactRow
          key={fact.id}
          fact={fact}
          pending={state.pendingId === fact.id}
          error={state.error?.id === fact.id ? state.error : null}
          onApprove={handleApprove}
          onReject={handleReject}
        />
      ))}
    </ul>
  );
}

function FactRow({
  fact,
  pending,
  error,
  onApprove,
  onReject,
}: {
  fact: ProposedFact;
  pending: boolean;
  error: { message: string; code?: "invalid_transition" } | null;
  onApprove: (factId: string) => void;
  onReject: (factId: string) => void;
}) {
  const isActionable = fact.status === "proposed";
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="neutral" size="sm">
            {factCategoryLabel(fact.category)}
          </Badge>
          <Badge variant={factStatusBadgeVariant(fact.status)} size="sm">
            {fact.status}
          </Badge>
          <Badge variant="neutral" size="sm">
            {fact.proposedBy}
          </Badge>
          {typeof fact.confidence === "number" && (
            <span className="text-xs text-muted-foreground tabular-nums">{Math.round(fact.confidence * 100)}%</span>
          )}
        </div>
        <span className="text-xs text-muted-foreground shrink-0">{formatRelativeShort(fact.createdAt)}</span>
      </div>
      <p className="text-sm text-foreground leading-snug">{fact.fact}</p>
      {isActionable && (
        <div className="flex gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" onClick={() => onApprove(fact.id)} disabled={pending}>
            <CheckIcon className="mr-2 w-3.5 h-3.5" />
            Approve
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onReject(fact.id)} disabled={pending}>
            <XMarkIcon className="mr-2 w-3.5 h-3.5" />
            Reject
          </Button>
        </div>
      )}
      {error && (
        <p className="text-xs text-destructive">
          {error.code === "invalid_transition"
            ? "Already reviewed by another teammate. Refresh to see the current state."
            : error.message}
        </p>
      )}
    </li>
  );
}

/**
 * Tight relative-time string ("3m", "2h", "5d") for the row metadata. Pure;
 * tested in __tests__/consistency-time.test.ts.
 */
export function formatRelativeShort(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const deltaSec = Math.max(0, Math.round((now.getTime() - then.getTime()) / 1000));
  if (deltaSec < 60) return `${deltaSec}s`;
  const min = Math.round(deltaSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d`;
  const mo = Math.round(day / 30);
  return `${mo}mo`;
}
