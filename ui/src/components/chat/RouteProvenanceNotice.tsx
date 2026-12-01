import { ArrowRight } from "lucide-react";
import type { ReactElement } from "react";
import type { AgentRouteProvenance } from "../../api/agent-session";
import { describeRouteSubstitution } from "../../lib/route-provenance-copy";

/**
 * Says, on the turn it belongs to, that Studio ran something other than what
 * was asked for.
 *
 * The transcript already names the model that RAN. What it never said is that a
 * substitution happened at all, so a user who picked Claude and got a Cursor
 * route saw only the Cursor name and no reason to think anything had changed.
 * Neutral `role="status"`, not an alert: the turn is fine, this is provenance.
 *
 * Renders nothing when the requested route is the one that ran — repeating the
 * assistant label would be noise, and `describeRouteSubstitution` owns that
 * judgement so the wire payload stays complete either way.
 */
export function RouteProvenanceNotice({ route }: { route: AgentRouteProvenance }): ReactElement | null {
  const described = describeRouteSubstitution(route);
  if (!described) return null;
  const { requestedLabel, effectiveLabel, effortLabel, reasonLabel, billingLabel } = described;

  return (
    <div
      data-testid="route-provenance-notice"
      data-requested-model={route.requestedModel}
      data-effective-model={route.effectiveModel}
      data-billing-identity={route.billingIdentity ?? undefined}
      role="status"
      aria-live="polite"
      className="inline-flex max-w-4/5 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span>
        Requested <span className="font-medium text-foreground">{requestedLabel}</span>
      </span>
      <ArrowRight className="size-3 shrink-0" aria-hidden />
      <span>
        ran on <span className="font-medium text-foreground">{effectiveLabel}</span>
        {effortLabel ? ` · ${effortLabel}` : ""}
      </span>
      {reasonLabel ? <span className="text-muted-foreground/80">· {reasonLabel}</span> : null}
      {/* Who paid is the half a substituted turn cannot show any other way: the
          transcript names the model that ran, never the account it billed. */}
      {billingLabel ? <span className="text-muted-foreground/80">· {billingLabel}</span> : null}
    </div>
  );
}
