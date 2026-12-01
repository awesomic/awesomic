// Not in the open-source edition. Private source: same path.
import type { BillingService } from "./billing-service.ts";

/** The fields core reads; every one stays unset, exactly as with `BILLING_ENABLED` off. */
export interface BillingComposition {
  billingService?: BillingService;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  billingReconciler?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  billingPurchases?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  billingCheckout?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  billingAccount?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  blackFridayPromo?: any;
  deleteAccountBilling?: (userId: string) => Promise<void>;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  teamBillingReconciler?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  teamPlansService?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  teamPlanSwitch?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
  scheduleMemberToFree?: (teamId: string, userId: string, reason: string) => Promise<any>;
  scheduleUserTeamPlansFree?: (userId: string) => Promise<void>;
  syncIncludedSeats?: (teamId: string) => Promise<unknown>;
}

export function createBillingComposition(..._args: unknown[]): BillingComposition {
  return {};
}
