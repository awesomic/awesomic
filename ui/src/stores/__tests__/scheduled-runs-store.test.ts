import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useScheduledRunsStore } = await import("../scheduled-runs-store");

const originalFetch = globalThis.fetch;

function rawSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    team_id: "22222222-2222-4222-8222-222222222222",
    project_id: "33333333-3333-4333-8333-333333333333",
    created_by: null,
    title: "Daily digest",
    prompt: "Summarize",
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
    run_count: 1,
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
    started_at: null,
    finished_at: null,
    error: null,
    model: "claude-opus-4-8",
    reasoning_effort: "high",
    cost_usd: 0.0421,
    input_tokens: 1200,
    output_tokens: 567,
    created_at: "2026-06-01T09:00:00Z",
    ...overrides,
  };
}

/** Route mock responses by URL substring so one fetch stub serves the whole flow. */
function routeFetch(routes: Array<{ match: string; body: unknown; status?: number }>): typeof fetch {
  return mock((url: string) => {
    const route = routes.find((r) => url.includes(r.match));
    const status = route?.status ?? 200;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(route?.body ?? {}),
    } as unknown as Response);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  installStoragePolyfills();
  useScheduledRunsStore.setState({
    schedules: [],
    executions: [],
    nextPendingFire: null,
    isLoading: false,
    error: null,
    projectId: null,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("scheduled-runs-store", () => {
  it("populates schedules, merges executions, and derives the soonest pending fire", async () => {
    globalThis.fetch = routeFetch([
      // executions route must be matched before the broader schedules route.
      { match: "/executions", body: { executions: [rawExecution()] } },
      {
        match: "/scheduled-runs",
        body: {
          scheduled_runs: [
            rawSchedule({ id: "a", next_run_at: "2026-06-02T09:00:00Z" }),
            rawSchedule({ id: "b", next_run_at: "2026-06-01T09:00:00Z" }),
            rawSchedule({ id: "c", status: "paused", next_run_at: "2026-05-31T09:00:00Z" }),
          ],
        },
      },
    ]);

    await useScheduledRunsStore.getState().fetchForProject("33333333-3333-4333-8333-333333333333");

    const state = useScheduledRunsStore.getState();
    expect(state.schedules).toHaveLength(3);
    expect(state.executions.length).toBeGreaterThan(0);
    expect(state.executions[0]?.costUsd).toBe(0.0421);
    // Soonest among ACTIVE schedules only — the paused 05-31 row is excluded.
    expect(state.nextPendingFire).toBe("2026-06-01T09:00:00Z");
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.projectId).toBe("33333333-3333-4333-8333-333333333333");
  });

  it("keeps a stable EMPTY array reference across error-path fetches", async () => {
    globalThis.fetch = routeFetch([{ match: "/scheduled-runs", body: { error: "boom" }, status: 500 }]);

    await useScheduledRunsStore.getState().fetchForProject("33333333-3333-4333-8333-333333333333");
    const first = useScheduledRunsStore.getState().schedules;
    await useScheduledRunsStore.getState().fetchForProject("33333333-3333-4333-8333-333333333333");
    const second = useScheduledRunsStore.getState().schedules;

    const state = useScheduledRunsStore.getState();
    expect(state.error).not.toBeNull();
    expect(state.isLoading).toBe(false);
    // Both error paths share the module-level EMPTY reference — never a freshly
    // allocated [], so selectors don't see a new identity and loop (§4 #4).
    expect(state.schedules).toBe(first);
    expect(first).toBe(second);
    expect(state.nextPendingFire).toBeNull();
  });

  it("re-fetches the active project after a mutation", async () => {
    const fetchMock = routeFetch([
      { match: "/pause", body: rawSchedule({ status: "paused" }) },
      { match: "/executions", body: { executions: [] } },
      { match: "/scheduled-runs", body: { scheduled_runs: [rawSchedule({ status: "paused" })] } },
    ]);
    globalThis.fetch = fetchMock;
    useScheduledRunsStore.setState({ projectId: "33333333-3333-4333-8333-333333333333" });

    await useScheduledRunsStore.getState().pause("11111111-1111-4111-8111-111111111111");

    expect(useScheduledRunsStore.getState().schedules[0]?.status).toBe("paused");
    // pause POST + listSchedules + one listExecutions = at least 3 fetches.
    expect((fetchMock as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("re-fetches the team-wide schedule page after a mutation", async () => {
    const fetchMock = routeFetch([
      {
        match: "/run-now",
        body: { status: "queued", execution_id: "77777777-7777-4777-8777-777777777777" },
        status: 202,
      },
      { match: "/executions", body: { executions: [rawExecution({ status: "enqueued" })] } },
      { match: "/scheduled-runs", body: { scheduled_runs: [rawSchedule({ run_count: 2 })] } },
    ]);
    globalThis.fetch = fetchMock;
    useScheduledRunsStore.setState({ projectId: null });

    const result = await useScheduledRunsStore.getState().runNow("11111111-1111-4111-8111-111111111111");

    expect(result.status).toBe("queued");
    expect(useScheduledRunsStore.getState().schedules[0]?.runCount).toBe(2);
    expect(useScheduledRunsStore.getState().executions[0]?.status).toBe("enqueued");
    // run-now POST + team-wide listSchedules + one listExecutions.
    expect((fetchMock as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
