import { afterEach, describe, expect, it, mock } from "bun:test";
import * as v from "valibot";
import modelCatalog from "../../lib/generated/model-catalog.json";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  ScheduleSchema,
  ScheduleExecutionSchema,
  createSchedule,
  deleteSchedule,
  getSchedule,
  listAllExecutions,
  listExecutions,
  listSchedules,
  pauseSchedule,
  runScheduleNow,
} = await import("../scheduled-runs");
const { ApiError } = await import("../client");
const { snakeToCamel } = await import("../case");
const { AgentProviderSchema } = await import("../agent-session");

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: Record<string, unknown> | null;
}

function rawSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    team_id: "22222222-2222-4222-8222-222222222222",
    project_id: "33333333-3333-4333-8333-333333333333",
    created_by: "44444444-4444-4444-8444-444444444444",
    title: "Daily digest",
    prompt: "Summarize the team's open tasks.",
    provider: "claude",
    model: "claude-opus-4-8",
    reasoning_effort: "high",
    recurrence: { kind: "daily", hour: 9, minute: 0 },
    timezone: "UTC",
    next_run_at: "2026-06-01T09:00:00Z",
    last_run_at: null,
    status: "active",
    task_id: null,
    max_runs: null,
    run_count: 3,
    created_at: "2026-05-30T10:00:00Z",
    updated_at: "2026-05-30T10:00:00Z",
    ...overrides,
  };
}

function rawExecution(overrides: Record<string, unknown> = {}) {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    scheduled_run_id: "11111111-1111-4111-8111-111111111111",
    scheduled_for: "2026-06-01T09:00:00Z",
    task_id: "66666666-6666-4666-8666-666666666666",
    message_id: null,
    agent_session_id: null,
    run_id: null,
    status: "succeeded",
    started_at: "2026-06-01T09:00:01Z",
    finished_at: "2026-06-01T09:00:30Z",
    error: null,
    requested_provider: "claude",
    requested_model: "claude-opus-4-8",
    effective_provider: "cursor",
    effective_model: "claude-opus-4-8",
    cost_attribution: "globally_reconciled",
    model: "claude-opus-4-8",
    reasoning_effort: "high",
    cost_usd: 0.0421,
    input_tokens: 1200,
    output_tokens: 567,
    created_at: "2026-06-01T09:00:00Z",
    ...overrides,
  };
}

function mockFetch(
  responseBody: unknown,
  status = 200,
): {
  capture: CapturedRequest | null;
  fetchMock: typeof fetch;
} {
  const capture: { value: CapturedRequest | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = {
      url,
      method: init?.method,
      body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
    };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;

  return {
    get capture() {
      return capture.value;
    },
    fetchMock: fn,
  };
}

describe("ScheduleSchema", () => {
  it("accepts a schedule row after API case conversion", () => {
    expect(v.safeParse(ScheduleSchema, snakeToCamel(rawSchedule())).success).toBe(true);
  });

  it("accepts an execution row after API case conversion", () => {
    expect(v.safeParse(ScheduleExecutionSchema, snakeToCamel(rawExecution())).success).toBe(true);
  });

  it("accepts pre-provenance execution rows during the additive migration rollout", () => {
    const legacy = rawExecution();
    delete legacy.requested_provider;
    delete legacy.requested_model;
    delete legacy.effective_provider;
    delete legacy.effective_model;
    delete legacy.cost_attribution;
    expect(v.safeParse(ScheduleExecutionSchema, snakeToCamel(legacy)).success).toBe(true);
  });

  it("rejects an unknown execution cost attribution", () => {
    expect(
      v.safeParse(ScheduleExecutionSchema, snakeToCamel(rawExecution({ cost_attribution: "per_execution" }))).success,
    ).toBe(false);
  });

  /**
   * The backend already stores `provider: "cursor"` on a schedule — it infers
   * the provider from a `cursor/…` model id. This picklist never learned that,
   * and because the list response validates the whole array, one Cursor
   * schedule fails the parse and the entire schedules view throws.
   */
  it("accepts every provider an agent session can carry", () => {
    for (const provider of AgentProviderSchema.options) {
      expect(v.safeParse(ScheduleSchema, snakeToCamel(rawSchedule({ provider }))).success).toBe(true);
    }
  });

  /**
   * The direction every other test here is blind to.
   *
   * `SCHEDULE_PROVIDERS` in the worker is now projected from the capability
   * catalog, so a provider becomes schedulable the moment the catalog declares
   * rows for it — with no edit on this side. This picklist is still written out
   * by hand. When the two disagree the backend accepts and persists the new
   * provider, and then `listSchedules()` rejects the whole array: the Cursor
   * outage this PR fixes, one provider later. The tests above only prove the
   * UI→schedule direction, which cannot see that coming.
   *
   * `model-catalog.json` is generated from the same capability catalog the
   * worker projects, and `models:check-catalog` fails CI when it is stale, so
   * pinning against it pins the backend's vocabulary without importing worker
   * code into a UI test.
   */
  it("carries every provider the generated capability catalog declares", () => {
    const catalogProviders = [...new Set(modelCatalog.models.map((model) => model.provider))].sort();

    expect([...AgentProviderSchema.options].sort()).toEqual(catalogProviders);
  });

  it("does not fail a whole schedule list because one row runs on Cursor", async () => {
    const h = mockFetch({
      scheduled_runs: [rawSchedule(), rawSchedule({ provider: "cursor", model: "cursor/composer-2.5" })],
    });
    globalThis.fetch = h.fetchMock;

    const { schedules } = await listSchedules();
    expect(schedules).toHaveLength(2);
    expect(schedules[1]?.provider).toBe("cursor");
  });

  it("does not fail a whole schedule list because one row runs on a cron expression", async () => {
    const h = mockFetch({
      scheduled_runs: [rawSchedule(), rawSchedule({ recurrence: { kind: "cron", expression: "0 9 * * 1-5" } })],
    });
    globalThis.fetch = h.fetchMock;

    const { schedules } = await listSchedules();
    expect(schedules[1]?.recurrence).toEqual({ kind: "cron", expression: "0 9 * * 1-5" });
  });

  it("rejects an unknown schedule provider instead of silently accepting drift", async () => {
    const h = mockFetch({ scheduled_runs: [rawSchedule({ provider: "anthropic" })] });
    globalThis.fetch = h.fetchMock;

    await expect(listSchedules()).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects an unknown schedule status instead of silently accepting drift", async () => {
    const h = mockFetch({ scheduled_runs: [rawSchedule({ status: "frozen" })] });
    globalThis.fetch = h.fetchMock;

    await expect(listSchedules()).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects an unknown execution status", async () => {
    const h = mockFetch({ executions: [rawExecution({ status: "crashed" })] });
    globalThis.fetch = h.fetchMock;

    await expect(listExecutions("11111111-1111-4111-8111-111111111111")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("scheduled-runs API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("lists schedules and encodes filters with snake_case query keys", async () => {
    const h = mockFetch({ scheduled_runs: [rawSchedule()] });
    globalThis.fetch = h.fetchMock;

    const result = await listSchedules({
      projectId: "33333333-3333-4333-8333-333333333333",
      status: "active",
    });

    expect(result.schedules[0]).toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      projectId: "33333333-3333-4333-8333-333333333333",
      status: "active",
      runCount: 3,
    });
    expect(h.capture?.url).toContain("/api/scheduled-runs?");
    expect(h.capture?.url).toContain("project_id=33333333-3333-4333-8333-333333333333");
    expect(h.capture?.url).toContain("status=active");
    expect(h.capture?.url).not.toContain("projectId=");
  });

  it("reads a single schedule by id", async () => {
    const h = mockFetch(rawSchedule());
    globalThis.fetch = h.fetchMock;

    const schedule = await getSchedule("11111111-1111-4111-8111-111111111111");

    expect(schedule?.title).toBe("Daily digest");
    expect(h.capture?.url).toBe("/api/scheduled-runs/11111111-1111-4111-8111-111111111111");
  });

  it("returns null for a missing schedule", async () => {
    const h = mockFetch({ error: "not found" }, 404);
    globalThis.fetch = h.fetchMock;

    await expect(getSchedule("missing")).resolves.toBeNull();
  });

  it("posts a create payload with camelCase converted to snake_case at the boundary", async () => {
    const h = mockFetch(rawSchedule(), 201);
    globalThis.fetch = h.fetchMock;

    await createSchedule({
      title: "Daily digest",
      prompt: "Summarize",
      recurrence: { kind: "daily", hour: 9, minute: 0 },
      maxRuns: 10,
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
      projectId: "33333333-3333-4333-8333-333333333333",
    });

    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.body).toMatchObject({
      title: "Daily digest",
      max_runs: 10,
      model: "gpt-5.5",
      reasoning_effort: "xhigh",
      project_id: "33333333-3333-4333-8333-333333333333",
      recurrence: { kind: "daily", hour: 9, minute: 0 },
    });
  });

  it("pauses a schedule via its action endpoint", async () => {
    const h = mockFetch(rawSchedule({ status: "paused" }));
    globalThis.fetch = h.fetchMock;

    const schedule = await pauseSchedule("11111111-1111-4111-8111-111111111111");

    expect(schedule.status).toBe("paused");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.url).toBe("/api/scheduled-runs/11111111-1111-4111-8111-111111111111/pause");
  });

  it("triggers a run-now and returns the queue verdict", async () => {
    const h = mockFetch({ status: "queued", execution_id: "55555555-5555-4555-8555-555555555555" }, 202);
    globalThis.fetch = h.fetchMock;

    const result = await runScheduleNow("11111111-1111-4111-8111-111111111111");

    expect(result).toEqual({ status: "queued", executionId: "55555555-5555-4555-8555-555555555555" });
    expect(h.capture?.url).toBe("/api/scheduled-runs/11111111-1111-4111-8111-111111111111/run-now");
  });

  it("deletes a schedule", async () => {
    const h = mockFetch({ deleted: true });
    globalThis.fetch = h.fetchMock;

    await expect(deleteSchedule("11111111-1111-4111-8111-111111111111")).resolves.toEqual({ deleted: true });
    expect(h.capture?.method).toBe("DELETE");
  });

  it("lists executions for a schedule with a limit", async () => {
    const h = mockFetch({ executions: [rawExecution()] });
    globalThis.fetch = h.fetchMock;

    const result = await listExecutions("11111111-1111-4111-8111-111111111111", { limit: 10 });

    expect(result.executions[0]).toMatchObject({ status: "succeeded", costUsd: 0.0421, inputTokens: 1200 });
    expect(h.capture?.url).toContain("/scheduled-runs/11111111-1111-4111-8111-111111111111/executions");
    expect(h.capture?.url).toContain("limit=10");
  });

  it("lists all executions across teams for admin with pagination", async () => {
    const h = mockFetch({ executions: [rawExecution()] });
    globalThis.fetch = h.fetchMock;

    const result = await listAllExecutions({ limit: 50, offset: 100 });

    expect(result.executions).toHaveLength(1);
    expect(h.capture?.url).toContain("/api/admin/scheduled-runs/executions?");
    expect(h.capture?.url).toContain("limit=50");
    expect(h.capture?.url).toContain("offset=100");
  });
});
