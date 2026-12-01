import { describe, expect, test } from "bun:test";
import { ComposioError, createComposioTransport } from "./composio-client.ts";
import { createComposioUsageLogs, parseExecutionLog } from "./composio-usage-logs.ts";

const base = {
  id: "log_1",
  timestamp: "2026-10-09T10:00:00.000Z",
  type: "tool.execution",
  status: "success",
  level: "info",
  metadata: {},
  metrics: {},
  parent: null,
};

describe("Composio execution logs", () => {
  test("reads the documented fields and the tool/toolkit wherever metadata names them", () => {
    expect(
      parseExecutionLog({ ...base, metadata: { tool: "gmail_fetch_emails", toolkit: { slug: "GMAIL" } } }),
    ).toEqual({
      id: "log_1",
      at: Date.parse("2026-10-09T10:00:00.000Z"),
      type: "tool.execution",
      status: "success",
      toolSlug: "GMAIL_FETCH_EMAILS",
      toolkit: "gmail",
      sessionId: null,
      userId: null,
      instantChargeUsd: null,
      instant: false,
    });
    const detail = parseExecutionLog({
      ...base,
      status: "failed",
      metadata: {
        tool_slug: "EXA_SEARCH",
        toolkit_slug: "exa",
        credential_source: "instant_account",
        instant_charge: "0.005",
      },
      context: { session_id: "trs_1" },
    });
    expect(detail).toMatchObject({ status: "failed", sessionId: "trs_1", instantChargeUsd: 0.005, instant: true });
  });

  test("reads the Composio user the call ran as from metadata.user_id", () => {
    const user = "studio_user_0b9c2f1e-6a3d-4c1b-9e8f-2a7d5c4b3e1f";
    expect(parseExecutionLog({ ...base, metadata: { user_id: user } }).userId).toBe(user);
    expect(parseExecutionLog({ ...base, metadata: { user_id: "" } }).userId).toBeNull();
    expect(parseExecutionLog({ ...base, metadata: { user_id: 42 } }).userId).toBeNull();
  });

  test("a zero instant charge on a connected account is not an Instant Tool", () => {
    const entry = parseExecutionLog({
      ...base,
      metadata: { credential_source: "connected_account", instant_charge: "0" },
    });
    expect(entry).toMatchObject({ instant: false, instantChargeUsd: 0 });
  });

  test("refuses a log without an id, a timestamp or a known status", () => {
    for (const bad of [{ ...base, id: "" }, { ...base, timestamp: "soon" }, { ...base, status: "pending" }, null]) {
      expect(() => parseExecutionLog(bad)).toThrow(ComposioError);
    }
  });

  test("sends the documented list and meter bodies and parses string quantities", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      const body = url.endsWith("/project/usage/tool_calls")
        ? { total_quantity: "7", groups: [{ key: "gmail", total_quantity: "7", event_count: 7 }] }
        : { logs: [base], next_cursor: "c2" };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const logs = createComposioUsageLogs(
      createComposioTransport({ apiKey: "k", baseUrl: "https://c.test", fetchImpl }),
    );
    const page = await logs.listExecutions({ fromMs: 1, toMs: 2, toolkit: "gmail", limit: 50 });
    expect(page.nextCursor).toBe("c2");
    expect(calls[0]).toEqual({
      url: "https://c.test/api/v3.1/logs/tool_execution",
      body: {
        limit: 50,
        cursor: null,
        time_range: { from: 1, to: 2 },
        filters: [{ field: "toolkit_slug", operator: "==", value: "gmail" }],
      },
    });
    expect(await logs.toolCallUsage({ fromMs: 1, toMs: 2, groupBy: "toolkit_slug" })).toEqual({
      total: 7,
      groups: [{ key: "gmail", total: 7 }],
    });
    expect(calls[1]?.body).toEqual({ from: 1, to: 2, group_by: "toolkit_slug", limit: 1000 });
  });
});
