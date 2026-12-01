import { describe, expect, test } from "bun:test";
import { MCP_TOOL_CALL_FAILED_ERROR_CODE, MCP_TOOL_CALL_OPERATION } from "@/monitoring/mcp-connector-call-extractor.ts";
import { createTurnConnectorCallSink, recordResolvedMcpBindingsForTurn } from "../turn-mcp-telemetry.ts";

const SCOPE = {
  taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  messageId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  provider: "claude",
};

const FAILED_CALL = {
  toolName: "mcp__tool_docs__search",
  operation: MCP_TOOL_CALL_OPERATION,
  success: false,
  errorCode: MCP_TOOL_CALL_FAILED_ERROR_CODE,
  durationMs: 12,
} as const;

/** Returns the `resolved_for_turn` attribution row the writer looks up first. */
function poolWithAttribution() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT")) {
        return {
          rows: [
            {
              slug: "docs",
              team_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              installation_id: "11111111-1111-4111-8111-111111111111",
              binding_id: "22222222-2222-4222-8222-222222222222",
              server_id: "33333333-3333-4333-8333-333333333333",
              version_id: "44444444-4444-4444-8444-444444444444",
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
}

describe("createTurnConnectorCallSink", () => {
  test("writes the turn's observed connector calls once it settles", async () => {
    const pool = poolWithAttribution();
    const sink = createTurnConnectorCallSink(pool as never);

    sink.observe(FAILED_CALL);
    await sink.flush(SCOPE);

    const insert = pool.calls.find((call) => call.sql.includes("INSERT INTO mcp_usage_events"));
    expect(insert).toBeDefined();
    expect(insert?.params).toContain("mcp__tool_docs__search");
    expect(insert?.params).toContain(MCP_TOOL_CALL_FAILED_ERROR_CODE);
  });

  test("a turn that called no connector writes nothing at all", async () => {
    const pool = poolWithAttribution();

    await createTurnConnectorCallSink(pool as never).flush(SCOPE);

    expect(pool.calls).toEqual([]);
  });

  test("flushing twice does not write the same call again", async () => {
    const pool = poolWithAttribution();
    const sink = createTurnConnectorCallSink(pool as never);

    sink.observe(FAILED_CALL);
    await sink.flush(SCOPE);
    const afterFirst = pool.calls.length;
    await sink.flush(SCOPE);

    expect(pool.calls.length).toBe(afterFirst);
  });

  test("collects nothing and flushes cleanly when the turn has no pool", async () => {
    const sink = createTurnConnectorCallSink(undefined);

    sink.observe(FAILED_CALL);

    await expect(sink.flush(SCOPE)).resolves.toBeUndefined();
  });
});

describe("recordResolvedMcpBindingsForTurn", () => {
  test("is fail-open: a telemetry write failure never surfaces to the turn", async () => {
    const pool = {
      query: async () => {
        throw new Error("connection terminated");
      },
    };

    await expect(recordResolvedMcpBindingsForTurn(pool as never, { ...SCOPE, bindings: [] })).resolves.toBeUndefined();
  });
});
