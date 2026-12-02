import type { ReactElement } from "react";
import { PROVIDER_SUBSCRIPTION_RISK_SUMMARY } from "@/components/settings/provider-subscription-ui";

/**
 * What connecting a personal plan means, in the same words Settings → Models shows before its
 * Connect button. Connecting from this sheet sends the current acknowledgement version, so the
 * summary is always on screen beside the step that connects.
 */
export function PlanConsentNote(): ReactElement {
  return (
    <p className="text-xs text-muted-foreground">
      By connecting you agree: {PROVIDER_SUBSCRIPTION_RISK_SUMMARY.join(" · ")}. Manage it any time in Settings →
      Models.
    </p>
  );
}
