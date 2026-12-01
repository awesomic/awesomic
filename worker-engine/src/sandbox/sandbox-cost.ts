// worker-engine/src/sandbox/sandbox-cost.ts
//
// Estimate the Vercel Sandbox compute cost of one agent turn so it can be
// deducted from the client's balance alongside token cost. Vercel bills two
// dimensions that matter here (verified against vercel.com/docs/sandbox/pricing):
//   - Provisioned Memory: $0.0212 / GB-hour, billed for the FULL wall-clock the
//     session is RUNNING (regardless of CPU activity). The dominant, deterministic
//     cost — derived from the acquire→release wall-clock.
//   - Active CPU: $0.128 / vCPU-hour, billed ONLY while code actually executes
//     (LLM I/O waits are free). Vercel reports the per-session active-CPU ms, which
//     we add when available; absent it, we bill memory only (conservative —
//     we under-bill rather than over-bill the client).

export const SANDBOX_MEMORY_USD_PER_GB_HOUR = 0.0212;
export const SANDBOX_ACTIVE_CPU_USD_PER_VCPU_HOUR = 0.128;
/** Vercel default provisioning: 2 vCPU × 2 GB. We don't override `vcpus` on acquire. */
export const SANDBOX_DEFAULT_MEMORY_GB = 4;

const MS_PER_HOUR = 3_600_000;

export interface SandboxComputeUsage {
  /** Wall-clock the sandbox session was RUNNING this turn (memory billed in full). */
  runningMs: number;
  /** Provisioned memory in GB. Defaults to the Vercel 2-vCPU default. */
  memoryGb?: number;
  /** Active CPU ms reported by Vercel for the session, or null when unavailable. */
  activeCpuMs?: number | null;
}

/** Pure: USD cost of one sandbox turn = provisioned memory + (best-effort) active CPU. */
export function estimateSandboxComputeCostUsd(usage: SandboxComputeUsage): number {
  const runningMs = Math.max(0, usage.runningMs);
  const memoryGb = usage.memoryGb ?? SANDBOX_DEFAULT_MEMORY_GB;
  const memoryCost = memoryGb * SANDBOX_MEMORY_USD_PER_GB_HOUR * (runningMs / MS_PER_HOUR);

  const activeCpuMs = Math.max(0, usage.activeCpuMs ?? 0);
  const cpuCost = SANDBOX_ACTIVE_CPU_USD_PER_VCPU_HOUR * (activeCpuMs / MS_PER_HOUR);

  return memoryCost + cpuCost;
}
