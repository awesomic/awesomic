import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { HOME_PATH } from "@/lib/new-task-draft";
import { isNativeShell } from "@/lib/runtime-platform";

/**
 * Pages that sell, price, or promote the product (billing, pricing, referrals, downloads) stay web-only:
 * the iOS app offers no purchases or rewards (App Review 3.1.1), so the native shell lands on home instead.
 */
export function WebOnlyRoute({ children }: { children: ReactNode }) {
  return isNativeShell() ? <Navigate to={HOME_PATH} replace /> : children;
}
