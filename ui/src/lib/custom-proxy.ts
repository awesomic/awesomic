import { useAuthStore } from "../stores/auth-store";
import { isFeatureEnabled } from "./feature-flags";

/** Team flag an app admin sets; the server refuses new proxies and skips existing ones without it. */
export const CUSTOM_PROXY_TEAM_FLAG = "custom_proxy";

export function useCustomProxyEnabled(): boolean {
  const user = useAuthStore((s) => s.user);
  // The API client camelCases JSONB keys too, so the live payload says `customProxy`.
  return isFeatureEnabled(user, CUSTOM_PROXY_TEAM_FLAG) || isFeatureEnabled(user, "customProxy");
}
