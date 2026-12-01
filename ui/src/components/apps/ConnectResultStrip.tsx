import { cva } from "class-variance-authority";
import { CircleCheck, CircleX, X } from "lucide-react";
import { Button } from "@/components/ui";
import { type ConnectFailureReason, type ConnectResult, joinNames } from "@/lib/apps-connect";

const headlineVariants = cva("inline-flex items-center gap-1.5 font-medium", {
  variants: { outcome: { connected: "text-emerald-700 dark:text-emerald-300", none: "text-foreground" } },
});

const REASON_COPY: Record<ConnectFailureReason, string> = {
  expired: "the sign-in took too long",
  mismatch: "a different account came back",
};

interface ConnectResultStripCopy {
  headline: string;
  ready: string | null;
  skipped: string | null;
  retryLabel: string | null;
}

/** Words for the strip shown after a sign-in chain. */
export function connectResultCopy(
  result: ConnectResult,
  nameOf: (toolkit: string) => string,
  retryable: readonly string[],
): ConnectResultStripCopy {
  const done = result.done.map(nameOf);
  const failed = result.failed.map(nameOf);
  const why = result.reason ? REASON_COPY[result.reason] : "not connected";
  const retryNames = retryable.map(nameOf);
  return {
    headline: done.length > 0 ? `${done.length} connected` : "Nothing connected",
    ready: done.length > 0 ? `${joinNames(done)} ${done.length === 1 ? "is" : "are"} ready.` : null,
    skipped: failed.length > 0 ? `${failed.length} skipped — ${joinNames(failed)}: ${why}.` : null,
    retryLabel: retryNames.length === 0 ? null : retryNames.length === 1 ? `Retry ${retryNames[0]}` : "Retry",
  };
}

interface ConnectResultStripProps {
  result: ConnectResult;
  nameOf: (toolkit: string) => string;
  /** Failed toolkits that can still be connected from this page. */
  retryable: string[];
  busy: boolean;
  onRetry: (toolkits: string[]) => void;
  onDismiss: () => void;
}

export function ConnectResultStrip({ result, nameOf, retryable, busy, onRetry, onDismiss }: ConnectResultStripProps) {
  const copy = connectResultCopy(result, nameOf, retryable);
  const anyDone = result.done.length > 0;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-muted px-3 py-2.5 text-sm"
    >
      <span className={headlineVariants({ outcome: anyDone ? "connected" : "none" })}>
        {anyDone ? <CircleCheck className="size-4" /> : <CircleX className="size-4" />}
        {copy.headline}
      </span>
      <span className="min-w-0 flex-1">
        {copy.ready}
        {copy.ready && copy.skipped ? " " : null}
        {copy.skipped ? <span className="text-muted-foreground">{copy.skipped}</span> : null}
      </span>
      {copy.retryLabel ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onRetry(retryable)}>
          {copy.retryLabel}
        </Button>
      ) : null}
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}
