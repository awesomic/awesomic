// Not in the open-source edition. Private source: same path.
// Vercel startup readiness runs only with USE_VERCEL_SANDBOX, which this edition cannot serve.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type VercelStartupReadinessLifecycle =
  | { attempt: number; event: "probe_started" }
  | { attempt: number; durationMs: number; event: "probe_passed" }
  | { attempt: number; delayMs: number; durationMs: number; error: unknown; event: "probe_failed" }
  | { attempt: number; durationMs: number; error: unknown; event: "circuit_open" };

export type VercelStartupReadinessMonitor = any;

export function createVercelStartupReadinessMonitor(_input: {
  emit?: (event: any) => void;
  [key: string]: any;
}): VercelStartupReadinessMonitor {
  throw new EditionUnavailableError("ee-cloud-runtime", "createVercelStartupReadinessMonitor");
}
