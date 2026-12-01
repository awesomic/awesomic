import { useEffect, useState } from "react";
import { getAdmissionConfigApi, getAdmissionModeApi, type InternalAdmissionMode } from "@/api/auth";
import { billingVisibleForMode } from "@/lib/billing/billing-visible";
import type { SocialProviderId } from "@/lib/social-login-start";

const ADMISSION_RETRY_MS = 1_000;

let cachedMode: InternalAdmissionMode | null = null;
let modeRequest: Promise<InternalAdmissionMode> | null = null;

/**
 * The worker-owned admission response is the trusted environment seam shared
 * by the auth and product surfaces. Billing is a customer capability, so the
 * UI stays closed until that response says this is a public deployment.
 */
export function useInternalAdmissionMode(): InternalAdmissionMode | null {
  // Static rendering has no worker response to consult. Keep the existing
  // customer markup for that pass; the browser immediately resolves the
  // deployment-owned policy before enabling any billing action.
  const [mode, setMode] = useState<InternalAdmissionMode | null>(
    cachedMode ?? (typeof window === "undefined" ? "public" : null),
  );

  useEffect(() => {
    // Another screen's request can land between this render and this effect.
    if (cachedMode) {
      setMode(cachedMode);
      return;
    }
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      modeRequest ??= getAdmissionModeApi();
      void modeRequest
        .then((nextMode) => {
          cachedMode = nextMode;
          if (active) setMode(nextMode);
        })
        .catch(() => {
          // Stay closed while the policy is unknown, but keep asking: a single
          // failed request must not leave customer Studio without signup or billing.
          modeRequest = null;
          if (active) retry = setTimeout(load, ADMISSION_RETRY_MS);
        });
    };
    load();
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, []);

  return mode;
}

export function useBillingVisible(): boolean {
  return billingVisibleForMode(useInternalAdmissionMode());
}

/** Configured direct providers for the native shell; web callers do not use this policy signal. */
export function useDirectLoginProviders(enabled: boolean): readonly SocialProviderId[] | null {
  const [providers, setProviders] = useState<readonly SocialProviderId[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      void getAdmissionConfigApi()
        .then((config) => {
          if (active) setProviders(config.directProviders);
        })
        .catch(() => {
          if (active) retry = setTimeout(load, ADMISSION_RETRY_MS);
        });
    };
    load();
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [enabled]);
  return providers;
}
