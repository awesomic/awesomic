import type { SandboxHandle, SandboxTimeoutSnapshot } from "./backend.ts";

/**
 * The single agent-work ceiling. A sandbox may run for the platform's own
 * session maximum: Vercel refuses an extension past 24 h
 * (`sandbox_timeout_invalid`, measured on the test team). The drain is timed
 * from the SDK-reported session deadline. Broker tokens, runner waits, remote
 * MCP tool calls and personal-plan session locks derive from it.
 */
export const PROJECT_VM_SESSION_CEILING_MS = 24 * 60 * 60 * 1000;
export const SANDBOX_IDLE_TIMEOUT_MARGIN_MS = 5 * 60 * 1000;
export const SANDBOX_TIMEOUT_EXTENSION_MIN_MS = 1_000;

export interface SandboxTimeoutExtensionPlanInput extends SandboxTimeoutSnapshot {
  nowMs: number;
  targetRemainingMs: number;
}

export interface SandboxTimeoutCoverageResult {
  covered: boolean;
  extensionMs: number;
  remainingMs: number | null;
}

const timeoutExtensionFlights = new WeakMap<object, Promise<void>>();

export function planSandboxTimeoutExtension(input: SandboxTimeoutExtensionPlanInput): number {
  const values = [input.createdAtMs, input.timeoutMs, input.nowMs, input.targetRemainingMs];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return 0;

  const deadlineMs = input.confirmedDeadlineMs ?? input.createdAtMs + input.timeoutMs;
  const remainingMs = Math.max(0, deadlineMs - input.nowMs);
  const neededMs = Math.max(0, input.targetRemainingMs - remainingMs);
  const capacityMs = Math.max(0, PROJECT_VM_SESSION_CEILING_MS - input.timeoutMs);
  const extensionMs = Math.min(neededMs, capacityMs);
  return extensionMs >= SANDBOX_TIMEOUT_EXTENSION_MIN_MS ? extensionMs : 0;
}

export async function ensureSandboxTimeoutRemaining(
  sandbox: Pick<SandboxHandle, "extendTimeout" | "getTimeoutSnapshot">,
  targetRemainingMs: number,
  nowMs: number | (() => number),
  minimumExtensionMs = 0,
  maximumDeadlineMs = Number.POSITIVE_INFINITY,
): Promise<number> {
  while (true) {
    const activeFlight = timeoutExtensionFlights.get(sandbox);
    if (!activeFlight) break;
    await activeFlight.catch(() => undefined);
  }

  const snapshot = sandbox.getTimeoutSnapshot?.();
  if (!snapshot) return 0;
  const plannedExtensionMs = planSandboxTimeoutExtension({
    ...snapshot,
    nowMs: typeof nowMs === "function" ? nowMs() : nowMs,
    targetRemainingMs,
  });
  const providerDeadlineMs = snapshot.confirmedDeadlineMs ?? snapshot.createdAtMs + snapshot.timeoutMs;
  const policyCapacityMs = Number.isFinite(maximumDeadlineMs)
    ? Math.max(0, maximumDeadlineMs - providerDeadlineMs)
    : Number.POSITIVE_INFINITY;
  const capacityMs = Math.min(Math.max(0, PROJECT_VM_SESSION_CEILING_MS - snapshot.timeoutMs), policyCapacityMs);
  const extensionMs = Math.min(capacityMs, Math.max(plannedExtensionMs, minimumExtensionMs));
  if (extensionMs === 0) return 0;

  const extensionFlight = sandbox.extendTimeout(extensionMs, maximumDeadlineMs);
  timeoutExtensionFlights.set(sandbox, extensionFlight);
  try {
    await extensionFlight;
    return extensionMs;
  } finally {
    if (timeoutExtensionFlights.get(sandbox) === extensionFlight) timeoutExtensionFlights.delete(sandbox);
  }
}

/** Extend if needed, then prove the provider snapshot covers the requested window. */
export async function ensureSandboxTimeoutCoverage(
  sandbox: Pick<SandboxHandle, "extendTimeout" | "getTimeoutSnapshot">,
  targetRemainingMs: number,
  nowMs: number | (() => number),
  requiredRemainingMs = targetRemainingMs,
  minimumExtensionMs = 0,
  maximumDeadlineMs = Number.POSITIVE_INFINITY,
): Promise<SandboxTimeoutCoverageResult> {
  const plannedAtMs = typeof nowMs === "function" ? nowMs() : nowMs;
  const extensionMs = await ensureSandboxTimeoutRemaining(
    sandbox,
    targetRemainingMs,
    plannedAtMs,
    minimumExtensionMs,
    maximumDeadlineMs,
  );
  const checkedAtMs = typeof nowMs === "function" ? nowMs() : nowMs;
  const snapshot = sandbox.getTimeoutSnapshot?.();
  if (!snapshot) return { covered: false, extensionMs, remainingMs: null };
  const remainingMs = (snapshot.confirmedDeadlineMs ?? snapshot.createdAtMs + snapshot.timeoutMs) - checkedAtMs;
  return {
    covered:
      Number.isFinite(remainingMs) && remainingMs >= Math.max(0, requiredRemainingMs - (checkedAtMs - plannedAtMs)),
    extensionMs,
    remainingMs,
  };
}
