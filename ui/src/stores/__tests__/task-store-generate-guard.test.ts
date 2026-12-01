/**
 * Tests for the shared run-API inflight guard (beginGenerate / endGenerate)
 * that protects against duplicate legacy run-API calls from prompt/retry surfaces.
 *
 * Rationale: see plan file indexed-bubbling-stroustrup.md. The guard is keyed
 * by taskId so it's self-targeted (CLAUDE.md gotcha #16). Two tasks must not
 * interfere; claim must be atomic so a second claim on the same task fails
 * until endGenerate releases.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { useTaskStore } from "../task-store";

function reset() {
  useTaskStore.setState({ generatingTasks: {} });
}

describe("task-store generate guard", () => {
  beforeEach(reset);

  it("beginGenerate returns true on first claim, false on second claim for same taskId", () => {
    const s = useTaskStore.getState();
    expect(s.beginGenerate("t1")).toBe(true);
    expect(useTaskStore.getState().beginGenerate("t1")).toBe(false);
  });

  it("endGenerate releases the guard so next beginGenerate succeeds", () => {
    const s = useTaskStore.getState();
    expect(s.beginGenerate("t1")).toBe(true);
    s.endGenerate("t1");
    expect(useTaskStore.getState().beginGenerate("t1")).toBe(true);
  });

  it("different taskIds are independent", () => {
    const s = useTaskStore.getState();
    expect(s.beginGenerate("t1")).toBe(true);
    expect(useTaskStore.getState().beginGenerate("t2")).toBe(true);
    // Both should still be held
    expect(useTaskStore.getState().beginGenerate("t1")).toBe(false);
    expect(useTaskStore.getState().beginGenerate("t2")).toBe(false);
  });

  it("endGenerate is a no-op when the guard was never claimed", () => {
    useTaskStore.getState().endGenerate("never-claimed");
    expect(useTaskStore.getState().generatingTasks["never-claimed"]).toBeUndefined();
  });
});
