import type { BillingStatus } from "@/api/billing";

/**
 * The billing owner answers a purchase as soon as Stripe took the money, but Somic's own
 * copy of the AI plan and credit balance follows through `/billing/refresh` and the
 * webhook, so the first read can still show the old ones. The page re-reads after each of
 * these waits — about 19 s in all — and stops at the first read that shows the purchase.
 */
export const PURCHASE_CONFIRM_DELAYS_MS: readonly number[] = [1000, 2000, 3000, 5000, 8000];

/** What an in-app payment charged, as far as Somic's own billing status has to show it. */
export interface PaidPurchase {
  /** What was charged, as the page names it, for the success notice. */
  names: string[];
  /** The AI plan key bought, or `null`: the status must name this plan, not just any plan. */
  aiPlanId: string | null;
  /** Set when credits were bought: the balance (dollars) before, `null` when it was unknown. */
  credits: { before: number | null } | null;
}

/**
 * Whether the status already shows the purchase. An AI plan needs the status to name that
 * plan: a teammate on a funded team already reads `"team"` before their own plan lands. Credits need a higher balance than the one the purchase started
 * from; without that starting point nothing can prove the credits landed, and a success the
 * page cannot prove is not shown. A talent plan lives only with the billing owner, whose
 * answer already proved it.
 */
export function isPurchaseReflected(purchase: PaidPurchase, status: BillingStatus): boolean {
  if (purchase.aiPlanId !== null && status.plan !== purchase.aiPlanId) return false;
  if (!purchase.credits) return true;
  return purchase.credits.before !== null && status.creditBalance > purchase.credits.before;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Read now, then again after each delay, until a read satisfies `isReflected`.
 * Resolves `true` on that read, `false` once the delays run out or `signal`
 * aborts. A failed read (`null`) just waits for the next one.
 */
export async function waitForPurchase<T>(options: {
  read: () => Promise<T | null>;
  isReflected: (value: T) => boolean;
  delays: readonly number[];
  signal: AbortSignal;
}): Promise<boolean> {
  const { read, isReflected, delays, signal } = options;
  for (let attempt = 0; ; attempt += 1) {
    if (signal.aborted) return false;
    const value = await read();
    if (signal.aborted) return false;
    if (value !== null && isReflected(value)) return true;
    const delay = delays[attempt];
    if (delay === undefined) return false;
    await pause(delay, signal);
  }
}
