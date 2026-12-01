import { ChevronDown } from "lucide-react";
import { type ReactElement, useId, useState } from "react";
import type { CompactBoundaryMetrics } from "../../api/agent-session";
import { type ContextCompactionReceiptEstimate, formatContextTokenCount } from "../../lib/context-window-stats";
import { cn } from "../ui/cn";

interface ContextCompactionReceiptProps {
  receipt: ContextCompactionReceiptEstimate;
  compact?: boolean;
}

const RECEIPT_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function ContextCompactionReceipt({ receipt, compact = false }: ContextCompactionReceiptProps): ReactElement {
  const [open, setOpen] = useState(false);
  const recapId = useId();
  const time = formatReceiptTime(receipt.createdAt);
  const detail = triggerDetail(receipt);
  return (
    <section
      aria-label="Context compacted"
      className={cn(
        "rounded-md border border-border bg-muted/40 text-xs text-muted-foreground",
        compact ? "px-2.5 py-2" : "my-2 px-3 py-2.5",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-medium text-foreground">Context compacted</span>
          <span>
            <span className="sr-only">Before: </span>
            {`≈${receipt.historicalBeforeLabel}`}
          </span>
          <span aria-hidden="true">→</span>
          <span>
            <span className="sr-only">After: </span>
            {`≈${receipt.historicalAfterLabel}`}
          </span>
          <span className="sr-only">estimated tokens</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span>{receiptTriggerLabel(receipt.trigger)}</span>
          <time dateTime={receipt.createdAt}>{time}</time>
        </div>
      </div>
      {detail ? <p className="mt-1 text-[11px]">{detail}</p> : null}

      <button
        type="button"
        aria-expanded={open}
        aria-controls={recapId}
        onClick={() => setOpen((current) => !current)}
        className="mt-2 inline-flex items-center gap-1 rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
      >
        {open ? "Hide recap" : "View recap"}
        <ChevronDown className={cn("size-3 transition-transform", open && "rotate-180")} aria-hidden="true" />
      </button>

      {open ? (
        <section
          id={recapId}
          aria-label="Context compaction recap"
          className="mt-2 border-t border-border pt-2 leading-relaxed whitespace-pre-wrap text-foreground"
        >
          {receipt.summary}
        </section>
      ) : null}
    </section>
  );
}

/**
 * Server-side trigger accounting, when the boundary row carries it. Current
 * rows name the context size and how it was measured; rows written before
 * `triggerSource` existed hold a cumulative usage sum, so they keep that label
 * rather than reading as "the context was that big".
 */
function triggerDetail(receipt: ContextCompactionReceiptEstimate): string | null {
  const metrics = receipt.metrics;
  if (!metrics || metrics.triggerTokens === undefined || metrics.thresholdTokens === undefined) return null;
  const window =
    metrics.contextWindowTokens === undefined
      ? ""
      : ` of a ${formatContextTokenCount(metrics.contextWindowTokens)} window`;
  const model = metrics.model ? ` on ${metrics.model}` : "";
  const subject = triggerSubject(metrics.triggerSource, formatContextTokenCount(metrics.triggerTokens));
  return `${subject} crossed the ${formatContextTokenCount(metrics.thresholdTokens)} threshold${window}${model}.`;
}

function triggerSubject(source: CompactBoundaryMetrics["triggerSource"], tokens: string): string {
  switch (source) {
    case "observed":
      return `Context ${tokens}`;
    case "transcript_estimate":
      return `Context ≈${tokens} (estimated from the chat)`;
    case undefined:
      return `Usage budget ${tokens}`;
  }
}

function receiptTriggerLabel(trigger: ContextCompactionReceiptEstimate["trigger"]): string {
  if (trigger === "manual") return "Manual";
  if (trigger === "deferred") return "Scheduled";
  return "Automatic";
}

function formatReceiptTime(createdAt: string): string {
  const parsed = Date.parse(createdAt);
  return Number.isFinite(parsed) ? RECEIPT_TIME_FORMATTER.format(parsed) : "Time unavailable";
}
