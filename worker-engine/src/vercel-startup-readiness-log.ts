// Not in the open-source edition. Private source: same path.
// Vercel snapshot readiness never runs here, so there is no probe event to log.
import type { VercelStartupReadinessLifecycle } from "./sandbox/vercel-readiness.ts";
import type { Logger } from "./shared/logger.ts";

export function logVercelStartupReadinessEvent(
  _log: Pick<Logger, "info" | "warn" | "error">,
  _event: VercelStartupReadinessLifecycle,
): void {}
