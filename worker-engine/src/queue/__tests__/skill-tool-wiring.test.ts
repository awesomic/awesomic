import { describe, expect, test } from "bun:test";
import {
  type SkillToolRuntime,
  SOMIC_SKILL_MCP_SERVER,
  SOMIC_SKILL_TOOL_NAMES,
} from "@/agent/capabilities/skill-tool.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import { runtimeConfigWithSkillTool } from "../agent-worker.ts";

const runtime: SkillToolRuntime = { pool: {} as PgPool, currentMessageId: "m" };
const session = { id: "s", task_id: "t" } as unknown as AgentSession;
const signal = new AbortController().signal;

describe("runtimeConfigWithSkillTool", () => {
  test("claude turns gain the skills mcp server + skill tools", () => {
    const base = { provider: "claude", allowedTools: ["Read"], mcpServers: {} } as never;
    const out = runtimeConfigWithSkillTool(base, runtime, session, signal);
    expect(out.mcpServers?.[SOMIC_SKILL_MCP_SERVER]).toBeDefined();
    for (const name of SOMIC_SKILL_TOOL_NAMES) {
      expect(out.allowedTools).toContain(name);
    }
    expect(out.allowedTools).toContain("Read");
  });

  test("codex turns gain the skills stdio MCP server", () => {
    const base = { provider: "codex", allowedTools: ["Read"], mcpServers: {} } as never;
    const out = runtimeConfigWithSkillTool(base, runtime, session, signal);
    const skillServer = out.mcpServers?.[SOMIC_SKILL_MCP_SERVER];
    expect(skillServer).toMatchObject({
      type: "stdio",
      command: "bun",
    });
    expect(skillServer).toHaveProperty("args");
    expect(skillServer).toHaveProperty("env.SOMIC_TASK_ID", "t");
    expect(skillServer).toHaveProperty("env.SOMIC_MESSAGE_ID", "m");
    for (const name of SOMIC_SKILL_TOOL_NAMES) {
      expect(out.allowedTools).toContain(name);
    }
    expect(out.allowedTools).toContain("Read");
  });
});
