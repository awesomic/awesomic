import { create } from "zustand";
import type { BillingStatus } from "../api/billing";
import { billingManageUrl, createPortal, getBillingStatus, refreshBillingStatus } from "../api/billing";
import {
  isPurchaseReflected,
  type PaidPurchase,
  PURCHASE_CONFIRM_DELAYS_MS,
  waitForPurchase,
} from "../lib/billing-purchase-confirmation";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

interface BillingState {
  status: BillingStatus | null;
  isLoading: boolean;
  error: string | null;
  /** Set with `error` when the fix lives elsewhere: the Awesomic web app's plans page. */
  errorManageUrl: string | null;
  pastDueDismissed: boolean;

  fetchStatus: () => Promise<void>;
  /**
   * After an in-app payment: re-read from the billing owner on a short backoff until
   * the status shows the purchase. Resolves `true` once it does, `false` when the
   * budget runs out or `signal` aborts (an aborted run writes nothing more).
   */
  confirmPurchase: (purchase: PaidPurchase, signal: AbortSignal) => Promise<boolean>;
  openPortal: () => Promise<void>;
  dismissPastDue: () => void;
}

const NO_ERROR = { error: null, errorManageUrl: null } as const;

function loadError(err: unknown): Pick<BillingState, "error" | "errorManageUrl"> {
  return { error: err instanceof Error ? err.message : "Failed to load billing", errorManageUrl: null };
}

/** A refused purchase: the server's sentence, plus where to go instead when it names a place. */
function purchaseError(err: unknown, fallback: string): Pick<BillingState, "error" | "errorManageUrl"> {
  return { error: err instanceof Error ? err.message : fallback, errorManageUrl: billingManageUrl(err) };
}

/**
 * One portal request at a time: a double click while the first request is
 * still out would open a second Stripe session.
 */
let portalRequestInFlight = false;

export const useBillingStore = create<BillingState>()((set, get) => ({
  status: null,
  isLoading: false,
  ...NO_ERROR,
  pastDueDismissed: false,

  fetchStatus: async () => {
    set({ isLoading: true, ...NO_ERROR });
    try {
      const status = await getBillingStatus();
      set({ status, isLoading: false });
    } catch (err) {
      set({ ...loadError(err), isLoading: false });
    }
  },

  confirmPurchase: (purchase, signal) => {
    set({ isLoading: true, ...NO_ERROR });
    return waitForPurchase({
      delays: PURCHASE_CONFIRM_DELAYS_MS,
      signal,
      isReflected: (status) => isPurchaseReflected(purchase, status),
      read: async () => {
        try {
          // A failed sync still lands through the background sync; read the
          // local status rather than show an error on a successful payment.
          const status = await refreshBillingStatus().catch(() => getBillingStatus());
          if (!signal.aborted) set({ status, isLoading: false, ...NO_ERROR });
          return status;
        } catch (err) {
          // Keep showing the last good status; only a page with none says why.
          if (!signal.aborted) set({ isLoading: false, ...(get().status ? NO_ERROR : loadError(err)) });
          return null;
        }
      },
    });
  },

  openPortal: async () => {
    if (portalRequestInFlight) return;
    portalRequestInFlight = true;
    set(NO_ERROR);
    try {
      const { url } = await createPortal();
      window.location.href = url;
    } catch (err) {
      set(purchaseError(err, "Failed to open portal"));
    } finally {
      portalRequestInFlight = false;
    }
  },

  dismissPastDue: () => {
    set({ pastDueDismissed: true });
  },
}));

registerAuthenticatedStateReset("billing-store", () => {
  useBillingStore.setState({ status: null, isLoading: false, ...NO_ERROR, pastDueDismissed: false });
});
