/**
 * Tests for the snake↔camel conversion helpers wired through `request()`.
 *
 * Invariant: wire = snake_case, UI = camelCase; conversion happens once at the
 * API boundary (AGENTS.md § Non-negotiable implementation rules.6 + §4 #21).
 */

import { describe, expect, it } from "bun:test";
import { camelToSnake, snakeToCamel } from "../case";

describe("snakeToCamel", () => {
  it("converts flat snake_case keys", () => {
    expect(snakeToCamel({ run_id: "r1", task_id: "t1" })).toEqual({ runId: "r1", taskId: "t1" });
  });

  it("converts nested objects recursively", () => {
    expect(snakeToCamel({ latest_run: { run_id: "r1", started_at: "now" } })).toEqual({
      latestRun: { runId: "r1", startedAt: "now" },
    });
  });

  it("converts arrays of objects element-wise", () => {
    expect(snakeToCamel({ items: [{ step_id: "s1" }, { step_id: "s2" }] })).toEqual({
      items: [{ stepId: "s1" }, { stepId: "s2" }],
    });
  });

  it("passes primitives through unchanged", () => {
    expect(snakeToCamel(42)).toBe(42);
    expect(snakeToCamel("hello_world")).toBe("hello_world"); // strings-as-values are NOT keys
    expect(snakeToCamel(null)).toBe(null);
    expect(snakeToCamel(undefined)).toBe(undefined);
    expect(snakeToCamel(true)).toBe(true);
  });

  it("preserves Date / File / Blob / FormData instances", () => {
    const d = new Date("2026-01-01");
    const f = new Blob(["x"]);
    const out = snakeToCamel<{ created_at: unknown; blob: unknown }>({ created_at: d, blob: f });
    expect((out as { createdAt: unknown }).createdAt).toBe(d);
    expect((out as { blob: unknown }).blob).toBe(f);
  });

  it("preserves leading underscore; converts the rest", () => {
    // Leading `_` is kept (matches backend `_upstream` prefix convention),
    // but internal `_x` still converts: `_foo_bar` → `_fooBar`.
    expect(snakeToCamel({ _upstream: 1, _foo_bar: 2 })).toEqual({ _upstream: 1, _fooBar: 2 });
  });

  it("handles deeply nested mixed structures", () => {
    const input = {
      run_id: "r1",
      steps: {
        by_status: { in_progress: 2 },
        items: [{ step_id: "s1", input_summary: { key_count: 3 } }],
      },
    };
    expect(snakeToCamel(input)).toEqual({
      runId: "r1",
      steps: {
        // Keys in Record<string, T> values are ALSO converted — conversion is
        // structural, not schema-aware. Consumers of `Record<string, T>`-shaped
        // wire fields (e.g. `runs_by_status`) must camel-key their lookups.
        byStatus: { inProgress: 2 },
        items: [{ stepId: "s1", inputSummary: { keyCount: 3 } }],
      },
    });
  });

  it("preserves key insertion order", () => {
    const input = { z_last: 1, a_first: 2, m_middle: 3 };
    expect(Object.keys(snakeToCamel(input) as object)).toEqual(["zLast", "aFirst", "mMiddle"]);
  });

  it("round-trips through camelToSnake (basic)", () => {
    const wire = { run_id: "r1", task_id: "t1", latest_run: { ended_at: null } };
    expect(camelToSnake(snakeToCamel(wire))).toEqual(wire);
  });
});

describe("camelToSnake", () => {
  it("converts flat camelCase keys", () => {
    expect(camelToSnake({ runId: "r1", taskId: "t1" })).toEqual({ run_id: "r1", task_id: "t1" });
  });

  it("converts nested objects recursively", () => {
    expect(camelToSnake({ latestRun: { runId: "r1", startedAt: "now" } })).toEqual({
      latest_run: { run_id: "r1", started_at: "now" },
    });
  });

  it("converts arrays of objects element-wise", () => {
    expect(camelToSnake([{ stepId: "s1" }, { stepId: "s2" }])).toEqual([{ step_id: "s1" }, { step_id: "s2" }]);
  });

  it("passes primitives and Date/Blob through unchanged", () => {
    expect(camelToSnake(42)).toBe(42);
    const d = new Date();
    const out = camelToSnake<{ started_at: unknown }>({ startedAt: d });
    expect(out.started_at).toBe(d);
  });

  it("is a no-op on already snake_case keys", () => {
    expect(camelToSnake({ run_id: "r1" })).toEqual({ run_id: "r1" });
  });

  it("handles trailing digits as part of the preceding lowercase run", () => {
    // `uiDesignV2` → `ui_design_v2`
    expect(camelToSnake({ uiDesignV2: true })).toEqual({ ui_design_v2: true });
  });
});

describe("bidirectional fixtures", () => {
  it("snakeToCamel handles the Run payload shape", () => {
    const wire = {
      id: "r1",
      task_id: "t1",
      status: "queued",
      session_id: "s1",
      started_at: null,
      ended_at: null,
      error: null,
      parent_run_id: null,
      revision_feedback: null,
    };
    expect(snakeToCamel(wire)).toEqual({
      id: "r1",
      taskId: "t1",
      status: "queued",
      sessionId: "s1",
      startedAt: null,
      endedAt: null,
      error: null,
      parentRunId: null,
      revisionFeedback: null,
    });
  });

  it("camelToSnake handles a request body with optional fields", () => {
    const body = {
      taskId: "t1",
      role: "auto",
      brief: "hello",
      variationCount: 2,
      draftImages: true,
    };
    expect(camelToSnake(body)).toEqual({
      task_id: "t1",
      role: "auto",
      brief: "hello",
      variation_count: 2,
      draft_images: true,
    });
  });
});
