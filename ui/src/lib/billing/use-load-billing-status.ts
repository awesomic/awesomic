import { useEffect } from "react";
import type { BillingStatus } from "@/api/billing";
import { useBillingVisible } from "@/lib/internal-admission";
import { useAuthStore } from "@/stores/auth-store";
import { useBillingStore } from "@/stores/billing-store";

/**
 * Loads the billing status feed once, when billing is visible to a signed-in person, and returns it. The studio
 * shell calls it so the banners and menus that only read the store have a status to read.
 */
export function useLoadBillingStatus(): BillingStatus | null {
  const status = useBillingStore((s) => s.status);
  const isLoading = useBillingStore((s) => s.isLoading);
  const error = useBillingStore((s) => s.error);
  const fetchStatus = useBillingStore((s) => s.fetchStatus);
  const billingVisible = useBillingVisible();
  const signedIn = useAuthStore((s) => s.user !== null);

  // Only a signed-in person has a billing status; a signed-out visitor on a
  // public page would only get a 401. A failed read stays failed until sign-in
  // resets the store: without the error check that 401 left no status and no
  // load, so this effect asked again in a tight loop.
  useEffect(() => {
    if (billingVisible && signedIn && !status && !isLoading && !error) void fetchStatus();
  }, [billingVisible, error, fetchStatus, isLoading, signedIn, status]);

  return status;
}
