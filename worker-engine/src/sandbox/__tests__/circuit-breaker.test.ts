import { describe, expect, test } from "bun:test";
import { CircuitBreaker } from "../circuit-breaker.ts";

describe("CircuitBreaker", () => {
  test("stays closed and attemptable below the failure threshold", () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => 0 });
    expect(cb.canAttempt()).toBe(true);
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("closed");
    expect(cb.canAttempt()).toBe(true);
  });

  test("trips OPEN at the threshold and fast-fails within the cooldown", () => {
    let t = 0;
    const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => t });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("open");
    expect(cb.canAttempt()).toBe(false);
    t = 999; // still inside cooldown
    expect(cb.canAttempt()).toBe(false);
  });

  test("half-opens after the cooldown and closes on a successful trial", () => {
    let t = 0;
    const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, now: () => t });
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.canAttempt()).toBe(false);
    t = 1000; // cooldown elapsed
    expect(cb.canAttempt()).toBe(true); // half-open trial
    expect(cb.getState()).toBe("half_open");
    cb.recordSuccess();
    expect(cb.getState()).toBe("closed");
    expect(cb.canAttempt()).toBe(true);
  });

  test("a failed half-open trial re-opens for another cooldown (no need to re-reach threshold)", () => {
    let t = 0;
    const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, now: () => t });
    cb.recordFailure();
    cb.recordFailure();
    t = 1000;
    expect(cb.canAttempt()).toBe(true); // half-open
    cb.recordFailure(); // trial fails → re-open
    expect(cb.getState()).toBe("open");
    expect(cb.canAttempt()).toBe(false);
    t = 1999;
    expect(cb.canAttempt()).toBe(false);
    t = 2000;
    expect(cb.canAttempt()).toBe(true); // re-opened cooldown elapsed
  });

  test("a success resets the consecutive-failure streak", () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => 0 });
    cb.recordFailure();
    cb.recordFailure();
    cb.recordSuccess(); // streak reset
    cb.recordFailure();
    cb.recordFailure(); // only 2 since reset → still closed
    expect(cb.getState()).toBe("closed");
    expect(cb.canAttempt()).toBe(true);
  });
});
