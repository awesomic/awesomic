// Not in the open-source edition. Private source: same path.
// Paid runtime-server billing is not here. Boot builds it only when a Stripe key is set; here it
// builds nothing, so every consumer takes its existing "no billing service" branch.

/** The method names core calls; only the signup grant keeps its input shape. */
export interface RuntimeBillingService {
  grantSignupOfferCredit(input: { userId: string; email: string; offerCode: string }): Promise<any>;
  createCheckoutSession(...args: any[]): Promise<any>;
  isCheckoutAbandoned(...args: any[]): Promise<boolean>;
  verifyWebhookSignature(...args: any[]): Promise<any>;
  [key: string]: any;
}

export function createRuntimeBillingService(..._args: any[]): RuntimeBillingService | undefined {
  return undefined;
}
