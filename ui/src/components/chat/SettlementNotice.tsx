import { Info } from "lucide-react";
import type { ReactElement } from "react";
import type { TurnSettlementNotice } from "../../api/task-conversation";
import { displayPaths } from "../../lib/display-paths";
import { describeSettlementNotice } from "../../lib/settlement-notice-copy";

/**
 * A calm, causal note under the assistant reply it belongs to.
 *
 * Deliberately NOT an error card: the reply above it is real, saved, and still
 * useful, so this uses the neutral muted surface and `role="status"` rather than
 * `role="alert"`. It explains what happened to the turn and stops there — no
 * retry, no scare, no raw logs. The replay refusal, when there was one, appears
 * only inside Details and is described as a safety action rather than the cause.
 */
export function SettlementNotice({ notice }: { notice: TurnSettlementNotice }): ReactElement {
  const { title, body, details, supportId } = describeSettlementNotice(notice);
  const hasDetails = details.length > 0 || supportId !== null;

  return (
    <div
      data-testid="settlement-notice"
      data-settlement-state={notice.state}
      role="status"
      aria-live="polite"
      className="inline-flex max-w-2xl rounded-md bg-muted/50 px-2.5 py-1.5 text-sm text-foreground"
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-foreground">{title}</div>
          <div className="break-words text-muted-foreground">{body}</div>
          {hasDetails ? (
            <details className="mt-0.5">
              <summary className="w-fit cursor-pointer text-text-muted text-xs hover:text-muted-foreground">
                Details
              </summary>
              <div className="mt-1 space-y-1 text-text-muted text-xs">
                {details.map((detail) => (
                  <p key={detail} className="break-words">
                    {displayPaths(detail)}
                  </p>
                ))}
                {supportId ? (
                  <p className="break-words">
                    Support ID: <span className="font-mono">{supportId}</span>
                  </p>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      </div>
    </div>
  );
}
