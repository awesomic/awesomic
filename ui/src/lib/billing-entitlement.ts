import type { AuthUser } from "../api/auth";
import type { BillingStatus } from "../api/billing";
import { instanceUiDefaults } from "./instance-ui-defaults";

let reportedMissingVerdict = false;

/**
 * App admins and staff (the instance's staff email domains): the UI never shows them a billing block or the
 * Free plan's view-only state. This decides only what the UI offers — the server
 * gate exempts nobody for being staff (`memberPlanStatus`), so a refused turn
 * still answers 402.
 */
export function isQuotaBypassUser(user: Pick<AuthUser, "role" | "email"> | null | undefined): boolean {
  if (!user) return false;
  if (user.role === "admin") return true;
  return instanceUiDefaults.staffEmailDomains.some((domain) => user.email.endsWith(`@${domain}`));
}

/**
 * Whether the server's turn gate would admit a generation for this account.
 *
 * The verdict is computed server-side by `checkQuota` and carried on the billing
 * status feed's `entitled` field. The UI must not re-derive it from subscription
 * rows, team budgets, or `unlimited_budget`: a second copy of that logic is
 * exactly what drifted and showed a paywall to unlimited-budget teams the server
 * was happy to run turns for.
 *
 * Do not read `plan` for this. `plan` says what funds the account, which is a
 * different question — `checkQuota` answers `"team"` for every funded team,
 * including one whose budget is exhausted, so keying on it opened the composer
 * for turns the server then refused with a 402 (the regression in #1906).
 *
 * There are three inputs, not two, and the third is the one that bites:
 *
 * - `entitled: true` — the gate admits this account.
 * - `entitled: false` — the gate refuses it. Only this blocks the composer.
 * - no verdict at all — a producer that predates the field. **Absent is not
 *   false.** Collapsing the two paywalls everyone served by that producer, which
 *   is how the billing-disabled `/billing/status` shipped a paywall to an entire
 *   environment. Treat it like a status that has not loaded: fail open, and say
 *   so loudly, because the server is the authority and still answers 402 when it
 *   really means to refuse.
 *
 * An unknown status (not fetched yet, or the request failed) is the same case:
 * the UI never pre-empts a decision only the server can make.
 */
export function isBillingEntitled(status: BillingStatus | null | undefined): boolean {
  if (!status) return true;
  if (typeof status.entitled !== "boolean") {
    if (!reportedMissingVerdict) {
      reportedMissingVerdict = true;
      console.error(
        "[billing] /billing/status returned no `entitled` verdict; treating the account as admitted. " +
          "A producer of this payload was not updated — see ui/src/lib/billing-entitlement.ts.",
      );
    }
    return true;
  }
  return status.entitled;
}
