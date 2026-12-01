// Not in the open-source edition. Private source: same path.
import type { AuthContext } from "@/api/middleware/auth.ts";

/** Release-QA canary actions (hidden type). */
export type CanaryRefusedAction = string;

/** No release-QA canary account in the open-source edition. */
export function isCanaryEmail(_email: string): boolean {
  return false;
}

export function refuseCanary(_ctx: Pick<AuthContext, "isCanary">, _action: CanaryRefusedAction): void {}
