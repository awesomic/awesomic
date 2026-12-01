import { describe, expect, mock, test } from "bun:test";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { SavedSkillCatalogHostCleanupError } from "@/agent/runtime-manual-skill-materialization.ts";
import type { ResolvedRuntimeSkillState } from "@/agent/skill-bindings.ts";
import { deliverRuntimeSkills } from "../runtime-skill-delivery.ts";

const TASK_ID = "00000000-0000-4000-8000-000000000001";
const SESSION_ID = "00000000-0000-4000-8000-000000000002";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000003";
const TEAM_ID = "00000000-0000-4000-8000-000000000004";
const USER_ID = "00000000-0000-4000-8000-000000000005";
const SKILL_ID = "00000000-0000-4000-8000-000000000006";
const VERSION_ID = "00000000-0000-4000-8000-000000000007";

const baseConfig: AgentRuntimeCapabilityConfig = {
  provider: "claude",
  allowedTools: ["Read"],
  mcpServers: {},
  settingSources: ["project"],
  permissionMode: "acceptEdits",
};

const skillState: ResolvedRuntimeSkillState = {
  skills: ["artifact-planning", "brand-guidelines"],
  bindings: [
    {
      skillId: SKILL_ID,
      versionId: VERSION_ID,
      sourceScopeId: MESSAGE_ID,
      teamId: TEAM_ID,
      userId: USER_ID,
      slug: "brand-guidelines",
      sourceKind: "manual",
      sourceScope: "prompt_slash",
    },
  ],
  teamId: TEAM_ID,
  userId: USER_ID,
};

function deliveryInput(
  overrides: {
    materializeSelected?: () => Promise<void>;
    materializeAvailable?: () => Promise<{ status: "ready" | "unavailable"; entryCount: number; truncated: boolean }>;
    recordUsage?: () => Promise<void>;
    warn?: ReturnType<typeof mock>;
  } = {},
) {
  const warn = overrides.warn ?? mock(() => {});
  return {
    input: {
      pool: {} as never,
      baseConfig,
      cwdPath: "/workspace/task",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: "/workspace/chat-context",
      skillState,
      logger: { warn } as never,
      availableSavedSkillCatalogMaterializer:
        overrides.materializeAvailable ?? (async () => ({ status: "ready" as const, entryCount: 1, truncated: false })),
      dependencies: {
        materializeSelected: overrides.materializeSelected ?? (async () => {}),
        recordUsage: overrides.recordUsage ?? (async () => {}),
      },
    },
    warn,
  };
}

describe("deliverRuntimeSkills", () => {
  test("materializes selected and discoverable Skills, records usage, and constructs runtime config", async () => {
    const materializeSelected = mock(async () => {});
    const materializeAvailable = mock(async () => ({ status: "ready" as const, entryCount: 1, truncated: false }));
    const recordUsage = mock(async () => {});
    const { input, warn } = deliveryInput({ materializeSelected, materializeAvailable, recordUsage });

    const result = await deliverRuntimeSkills(input);

    expect(materializeSelected).toHaveBeenCalledWith({
      pool: input.pool,
      cwdPath: "/workspace/task",
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: "/workspace/chat-context",
      bindings: skillState.bindings,
    });
    expect(materializeAvailable).toHaveBeenCalledWith({
      pool: input.pool,
      cwdPath: "/workspace/task",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: "/workspace/chat-context",
    });
    expect(recordUsage).toHaveBeenCalledWith(input.pool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      bindings: skillState.bindings,
      runtimeSkills: skillState.skills,
      teamId: TEAM_ID,
      userId: USER_ID,
    });
    expect(result).toEqual({
      ...baseConfig,
      skills: skillState.skills,
      savedSkillCatalogStatus: "ready",
    });
    expect(result.skills).not.toBe(skillState.skills);
    expect(warn).not.toHaveBeenCalled();
  });

  test("warns and fails open with an unavailable catalog after an ordinary catalog error", async () => {
    const catalogError = new Error("catalog query failed");
    const recordUsage = mock(async () => {});
    const { input, warn } = deliveryInput({
      materializeAvailable: async () => {
        throw catalogError;
      },
      recordUsage,
    });

    const result = await deliverRuntimeSkills(input);

    expect(result).toEqual({
      ...baseConfig,
      skills: skillState.skills,
      savedSkillCatalogStatus: "unavailable",
    });
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("available saved skill catalog materialization failed", {
      session_id: SESSION_ID,
      task_id: TASK_ID,
      error: "catalog query failed",
    });
  });

  test("fails closed when saved Skill catalog host cleanup cannot be proven", async () => {
    const cleanupError = new SavedSkillCatalogHostCleanupError(new Error("cleanup failed"));
    const recordUsage = mock(async () => {});
    const { input, warn } = deliveryInput({
      materializeAvailable: async () => {
        throw cleanupError;
      },
      recordUsage,
    });

    await expect(deliverRuntimeSkills(input)).rejects.toBe(cleanupError);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test("warns on usage recording failure without losing the constructed config", async () => {
    const { input, warn } = deliveryInput({
      recordUsage: async () => {
        throw new Error("usage insert failed");
      },
    });

    const result = await deliverRuntimeSkills(input);

    expect(result).toEqual({
      ...baseConfig,
      skills: skillState.skills,
      savedSkillCatalogStatus: "ready",
    });
    expect(warn).toHaveBeenCalledWith("failed to record skill usage", {
      session_id: SESSION_ID,
      task_id: TASK_ID,
      error: "usage insert failed",
    });
  });
});
