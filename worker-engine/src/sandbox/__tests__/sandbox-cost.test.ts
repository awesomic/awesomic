// worker-engine/src/sandbox/__tests__/sandbox-cost.test.ts
import { describe, expect, test } from "bun:test";
import {
  estimateSandboxComputeCostUsd,
  SANDBOX_ACTIVE_CPU_USD_PER_VCPU_HOUR,
  SANDBOX_DEFAULT_MEMORY_GB,
  SANDBOX_MEMORY_USD_PER_GB_HOUR,
} from "../sandbox-cost.ts";

const HOUR_MS = 3_600_000;

describe("estimateSandboxComputeCostUsd", () => {
  test("memory-only: full-hour 4 GB session costs memoryGb × rate", () => {
    const cost = estimateSandboxComputeCostUsd({ runningMs: HOUR_MS, activeCpuMs: 0 });
    expect(cost).toBeCloseTo(SANDBOX_DEFAULT_MEMORY_GB * SANDBOX_MEMORY_USD_PER_GB_HOUR, 6); // 4 × 0.0212 = 0.0848
  });

  test("adds active-CPU cost when reported", () => {
    // 4 GB for 30 min + 6 min (0.1 h) of active CPU.
    const cost = estimateSandboxComputeCostUsd({ runningMs: HOUR_MS / 2, activeCpuMs: 0.1 * HOUR_MS });
    const memory = SANDBOX_DEFAULT_MEMORY_GB * SANDBOX_MEMORY_USD_PER_GB_HOUR * 0.5;
    const cpu = SANDBOX_ACTIVE_CPU_USD_PER_VCPU_HOUR * 0.1;
    expect(cost).toBeCloseTo(memory + cpu, 6);
  });

  test("null active CPU falls back to memory-only (conservative under-bill)", () => {
    const withNull = estimateSandboxComputeCostUsd({ runningMs: HOUR_MS, activeCpuMs: null });
    const memoryOnly = estimateSandboxComputeCostUsd({ runningMs: HOUR_MS, activeCpuMs: 0 });
    expect(withNull).toBe(memoryOnly);
  });

  test("honors a custom memoryGb (e.g. a higher-vCPU sandbox)", () => {
    const cost = estimateSandboxComputeCostUsd({ runningMs: HOUR_MS, memoryGb: 8, activeCpuMs: 0 });
    expect(cost).toBeCloseTo(8 * SANDBOX_MEMORY_USD_PER_GB_HOUR, 6);
  });

  test("clamps negative durations to zero", () => {
    expect(estimateSandboxComputeCostUsd({ runningMs: -5000, activeCpuMs: -10 })).toBe(0);
  });

  test("has a zero-cost lower boundary when neither billable dimension ran", () => {
    expect(estimateSandboxComputeCostUsd({ runningMs: 0, activeCpuMs: null })).toBe(0);
  });

  test("a typical sub-minute turn costs a fraction of a cent", () => {
    const cost = estimateSandboxComputeCostUsd({ runningMs: 20_000, activeCpuMs: 3_000 });
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeLessThan(0.01);
  });
});
