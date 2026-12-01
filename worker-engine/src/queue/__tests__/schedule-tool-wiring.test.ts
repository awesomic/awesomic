import { describe, expect, test } from "bun:test";
import {
  type ScheduleToolRuntime,
  SOMIC_SCHEDULE_MCP_SERVER,
  SOMIC_SCHEDULE_TOOL_NAMES,
} from "@/agent/capabilities/schedule-tool.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { runtimeConfigWithScheduleTool } from "../agent-worker.ts";

const runtime: ScheduleToolRuntime = { pool: {} as PgPool, service: {} as SchedulingStore, currentMessageId: "m" };
const session = { id: "s", task_id: "t" } as unknown as AgentSession;
const signal = new AbortController().signal;

describe("runtimeConfigWithScheduleTool", () => {
  test("claude turns gain the schedule mcp server + all six tool names", () => {
    const base = { provider: "claude", allowedTools: ["Read"], mcpServers: {} } as never;
    const out = runtimeConfigWithScheduleTool(base, runtime, session, signal);
    expect(out.mcpServers?.[SOMIC_SCHEDULE_MCP_SERVER]).toBeDefined();
    for (const name of SOMIC_SCHEDULE_TOOL_NAMES) {
      expect(out.allowedTools).toContain(name);
    }
    expect(out.allowedTools).toContain("Read"); // existing tools preserved
  });

  test("codex turns gain the schedule stdio MCP server", () => {
    const base = { provider: "codex", allowedTools: ["Read"], mcpServers: {} } as never;
    const out = runtimeConfigWithScheduleTool(base, runtime, session, signal);
    const scheduleServer = out.mcpServers?.[SOMIC_SCHEDULE_MCP_SERVER];
    expect(scheduleServer).toMatchObject({
      type: "stdio",
      command: "bun",
    });
    expect(scheduleServer).toHaveProperty("args");
    expect(scheduleServer).toHaveProperty("env.SOMIC_TASK_ID", "t");
    // The stdio server acts as the author of this turn's message.
    expect(scheduleServer).toHaveProperty("env.SOMIC_MESSAGE_ID", "m");
    for (const name of SOMIC_SCHEDULE_TOOL_NAMES) {
      expect(out.allowedTools).toContain(name);
    }
    expect(out.allowedTools).toContain("Read");
  });
});
