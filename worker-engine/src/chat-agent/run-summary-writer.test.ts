import { expect, test } from "bun:test";
import { AGENT_TURN_FAILURE_CAUSES } from "@/shared/types/events.ts";
import { createRunSummaryWriter, mapRunState } from "./run-summary-writer.ts";

test("canonical status mapping gives pending questions exclusive priority", () => {
  for (const status of ["queued", "running", "compacting"] as const)
    expect(mapRunState(status, [], null, null)).toEqual({ status: "working", cause: null });
  for (const status of ["idle", "awaiting_user", "archived"] as const)
    expect(mapRunState(status, [], null, null)).toEqual({ status: "done", cause: null });
  expect(mapRunState("interrupted", [], null, null)).toEqual({ status: "done", cause: "user_stop" });
  expect(mapRunState("interrupted", [], null, "worker_restart")).toEqual({ status: "failed", cause: "worker_restart" });
  expect(mapRunState("interrupted", [], null, "project_vm_session_limit")).toEqual({
    status: "failed",
    cause: "project_vm_session_limit",
  });
  expect(mapRunState("interrupted", [], null, "not_a_studio_cut")).toEqual({ status: "done", cause: "user_stop" });
  for (const status of ["error", "idle", "running"] as const)
    expect(mapRunState(status, ["q"], "provider_process_exit", null)).toEqual({ status: "needs_input", cause: null });
});

test("all canonical failure causes survive as stable copy lookup keys", () => {
  for (const cause of AGENT_TURN_FAILURE_CAUSES)
    expect(mapRunState("error", [], cause, null)).toEqual({ status: "failed", cause });
  expect(mapRunState("error", [], "untrusted raw error", null)).toEqual({ status: "failed", cause: "unclassified" });
});

test("step-only publications throttle reads before connecting while lifecycle hints bypass and kinds cache", async () => {
  let connections = 0,
    eligibilityReads = 0,
    now = 10000;
  const client = { query: async () => ({ rows: [] }), release: () => undefined };
  const pool = {
    query: async () => {
      eligibilityReads++;
      return { rows: [{ eligible: true }] };
    },
    connect: async () => {
      connections++;
      return client;
    },
  } as unknown as import("@/db/pool.ts").PgPool;
  const writer = createRunSummaryWriter(pool, { publish: async () => undefined }, () => now);
  const event = {
    session_id: "one",
    message_type: "tool_use",
    role: "assistant",
  } as import("@/shared/types/events.ts").AgentEventEnvelope;
  await Promise.all(Array.from({ length: 100 }, () => writer.onPublish(event)));
  expect(connections).toBe(1);
  expect(eligibilityReads).toBe(1);
  await writer.onPublish({ ...event, message_type: "lifecycle" });
  expect(connections).toBe(2);
  await writer.onPublish({ ...event, message_type: "agent_question" });
  expect(connections).toBe(3);
  await writer.onPublish(event);
  expect(connections).toBe(3);
  now += 2000;
  await writer.onPublish(event);
  expect(connections).toBe(4);
  const ignored = createRunSummaryWriter(
    {
      query: async () => ({ rows: [{ eligible: false }] }),
      connect: async () => {
        throw new Error("ineligible kinds must not snapshot");
      },
    } as unknown as import("@/db/pool.ts").PgPool,
    { publish: async () => undefined },
  );
  await ignored.onPublish(event);
  await ignored.onPublish({ ...event, message_type: "lifecycle" });
});

test("a dropped tool burst receives one trailing summary refresh", async () => {
  let reads = 0;
  const pool = {
    query: async () => ({ rows: [{ eligible: true }] }),
    connect: async () => {
      reads++;
      return { query: async () => ({ rows: [] }), release: () => {} };
    },
  } as unknown as import("@/db/pool.ts").PgPool;
  const writer = createRunSummaryWriter(pool, { publish: async () => {} }, Date.now);
  const event = {
    session_id: "trailing",
    message_type: "tool_use",
    role: "assistant",
  } as import("@/shared/types/events.ts").AgentEventEnvelope;
  await writer.onPublish(event);
  await Promise.all(Array.from({ length: 10 }, () => writer.onPublish(event)));
  expect(reads).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  expect(reads).toBe(2);
}, 4000);
