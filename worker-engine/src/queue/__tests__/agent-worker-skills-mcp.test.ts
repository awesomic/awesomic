/**
 * Phase 1 agent-worker — covers the dequeue / runOne / ack lifecycle with
 * fakes for QueueManager + AgentSessionStore + ChatEventBus + SDK queryFn.
 *
 * Locks:
 *   * runs an agent-turn job: flips status running → idle, persists envelopes
 *     to the store, publishes them on the bus, captures provider_session_id.
 *   * filters foreign jobs (payload.kind !== AGENT_TURN_JOB_TYPE) — nack
 *     so the v1 consumer can pick them up.
 *   * marks status `error` when the SDK throws mid-stream.
 *   * `enqueueAgentTurn` writes a QueueJob with the right tag.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn } from "../../agent/loop.ts";
import { clearRuntimeCapabilityCacheForTests, getRuntimeCapabilityPrompt } from "../../agent/runtime-capabilities.ts";
import {
  MCP_TOOL_CALL_FAILED_ERROR_CODE,
  MCP_TOOL_CALL_OPERATION,
} from "../../monitoring/mcp-connector-call-extractor.ts";
import { createAgentWorker as createAgentWorkerImpl } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  assistantText,
  deferred,
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  recordingQuery,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
import {
  alwaysHeldJobOwnership,
  connectableUnitPool,
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  emptyWorkspaceSync,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  PROJECT_ID,
  payloadJob,
  permissiveRuntimeServerReplayFence,
  SESSION_ID,
  SKILL_ID,
  TASK_ID,
  TEAM_ID,
  testRuntimeTurnLockPool,
  USER_ID,
  unavailableSavedSkillCatalogMaterializer,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

/**
 * Every host turn reads the process-wide runtime capability report. Cold, it probes a dozen real
 * host CLIs (`python3`, `pip3`, `gh`, …), which took 3 s on a loaded runner and spent a turn's whole
 * wait budget (#4606). No case here is about the host, so each starts from a report built by a
 * runner that finds no CLI; the cache is left empty for the next file.
 */
beforeEach(async () => {
  clearRuntimeCapabilityCacheForTests();
  await getRuntimeCapabilityPrompt({
    profile: "worker",
    runner: {
      async run() {
        return { exitCode: 127, stdout: "", stderr: "not found" };
      },
    },
    env: {},
    chromiumCandidates: [],
  });
});
afterAll(clearRuntimeCapabilityCacheForTests);

describe("createAgentWorker", () => {
  test("delivers explicitly selected skills without widening them from presentation wording", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        poolCalls.push({ sql, params });
        if (
          (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) ||
          (sql.includes("FROM tasks") && sql.includes("WHERE id = $1"))
        ) {
          return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }] };
        }
        if (sql.includes("FROM skill_bindings")) {
          return {
            rows: [
              {
                skill_id: SKILL_ID,
                version_id: null,
                team_id: TEAM_ID,
                user_id: USER_ID,
                slug: "image-prompting",
                source_kind: "system",
                source_scope: "prompt_slash",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Create a presentation using the selected skill",
      pool: pool as never,
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.skills).toEqual(["artifact-planning", "workspace-safety", "image-prompting"]);
    expect(poolCalls.some((call) => call.sql.includes("INSERT INTO skill_usage_events"))).toBe(true);
  });

  test("starts independent agent-tool and skill DB resolution concurrently", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "agent-worker-runtime-bindings-"));
    const s = fakeStore();
    s.session.cwd_path = join(artifactsRoot, "artifacts", TASK_ID);
    const b = fakeBus();
    const q = fakeQueue();
    const release = deferred<void>();
    const started = new Set<string>();
    let taskSeedReads = 0;
    const providerOptions: Record<string, unknown> = {};
    const pool = {
      async query(sql: string) {
        if (sql.includes("JOIN agent_sessions AS candidate")) {
          return { rows: [{ provider_options: providerOptions }] };
        }
        if (sql.includes("sandbox_name") && sql.includes("FROM tasks")) {
          return {
            rows: [
              {
                sandbox_name: null,
                team_id: TEAM_ID,
                created_by: USER_ID,
                project_id: PROJECT_ID,
              },
            ],
          };
        }
        if (sql.includes("SELECT id, title, team_id, project_id") && sql.includes("FROM tasks")) {
          taskSeedReads += 1;
          return {
            rows: [{ id: TASK_ID, title: "Runtime bindings", team_id: null, project_id: null }],
          };
        }
        if (sql.includes("FROM tasks") && sql.includes("team_id::text")) {
          started.add(sql.includes("created_by::text") ? "skills" : "agent-tools");
          await release.promise;
          return {
            rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID }],
          };
        }
        return { rows: [] };
      },
      async connect() {
        return {
          async query(sql: string, params: unknown[] = []) {
            if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
            if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE")) {
              return { rows: [{ id: TASK_ID }] };
            }
            if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
              return { rows: [{ id: SESSION_ID, provider_options: providerOptions }] };
            }
            if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
              providerOptions[String(params[1])] = JSON.parse(String(params[2])) as unknown;
              return { rows: [{ provider_options: providerOptions }] };
            }
            throw new Error(`unexpected seed-state SQL: ${sql}`);
          },
          release() {},
        };
      },
    };
    const worker = createAgentWorkerImpl({
      queue: q.manager as unknown as QueueManager,
      jobOwnership: alwaysHeldJobOwnership,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "parallel runtime bindings",
      resolveChatContext: async () => null,
      useVercelSandbox: false,
      pool: connectableUnitPool(pool as never),
      runtimeTurnLockPool: testRuntimeTurnLockPool,
      availableSavedSkillCatalogMaterializer: unavailableSavedSkillCatalogMaterializer,
      runtimeServerReplayFence: permissiveRuntimeServerReplayFence,
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => started.size === 2, 1000);
      expect([...started].sort()).toEqual(["agent-tools", "skills"]);
      expect(taskSeedReads).toBe(1);
      release.resolve();
      await waitFor(() => worker.processed >= 1, 2000);
    } finally {
      release.resolve();
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("records normalized skill usage for claude, codex, and opencode sessions", async () => {
    for (const provider of ["claude", "codex", "opencode"] as const) {
      const s = fakeStore(provider);
      const b = fakeBus();
      const q = fakeQueue();
      const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        async query(sql: string, params: unknown[] = []) {
          poolCalls.push({ sql, params });
          if (
            (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) ||
            (sql.includes("FROM tasks") && sql.includes("WHERE id = $1"))
          ) {
            return {
              rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }],
            };
          }
          if (sql.includes("FROM skill_bindings")) {
            return {
              rows: [
                {
                  skill_id: SKILL_ID,
                  version_id: null,
                  team_id: TEAM_ID,
                  user_id: USER_ID,
                  slug: "image-prompting",
                  source_kind: "system",
                  source_scope: "prompt_slash",
                },
              ],
            };
          }
          return { rows: [] };
        },
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => `use selected skill with ${provider}`,
        pool: pool as never,
        queryFn: recordingQuery([initMsg(), resultSuccess()], () => undefined),
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      const usageInsert = poolCalls.find((call) => call.sql.includes("INSERT INTO skill_usage_events"));
      expect(usageInsert, `${provider} should record normalized skill usage`).toBeDefined();
      expect(usageInsert?.params).toContain(SKILL_ID);
      expect(usageInsert?.params).toContain(SESSION_ID);
      expect(s.statusHistory.at(-1)).toBe("idle");
    }
  });

  test("does not add runtime skills from prompt wording when there are no explicit bindings", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        poolCalls.push({ sql, params });
        if (
          (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) ||
          (sql.includes("FROM tasks") && sql.includes("WHERE id = $1"))
        ) {
          return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }] };
        }
        return { rows: [] };
      },
    };
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Create a landing page for an AI startup",
      pool: pool as never,
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.skills).toBe("all");
    expect(poolCalls.some((call) => call.sql.includes("slug = ANY"))).toBe(false);
    expect(poolCalls.some((call) => call.sql.includes("INSERT INTO skill_usage_events"))).toBe(false);
  });

  test("resolves configured project MCP tools into the agent turn runtime config", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        poolCalls.push({ sql, params });
        if (
          (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) ||
          (sql.includes("FROM tasks") && sql.includes("WHERE id = $1"))
        ) {
          return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }] };
        }
        if (sql.includes("FROM skill_bindings")) {
          return { rows: [] };
        }
        if (sql.includes("FROM mcp_bindings")) {
          return {
            rows: [
              {
                binding_id: "11111111-1111-4111-8111-111111111111",
                installation_id: "22222222-2222-4222-8222-222222222222",
                server_id: "33333333-3333-4333-8333-333333333333",
                version_id: "44444444-4444-4444-8444-444444444444",
                slug: "docs",
                source_kind: "verified_remote",
                transport_kind: "streamable_http",
                endpoint_url: "https://docs.example.test/mcp",
                secret_schema: {},
                tool_manifest: [
                  { name: "search", label: "Search docs", capability_class: "search", default_policy: "always_allow" },
                ],
                risk_level: "low",
                source_scope: "project_available",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "use docs tool",
      pool: pool as never,
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.mcpServers?.tool_docs).toBeDefined();
    expect(seenOptions?.mcpServers?.tool_docs).toMatchObject({
      type: "stdio",
      command: "bun",
      args: ["run", expect.stringContaining("/tools/mcp-remote-proxy.ts")],
      env: {
        SOMIC_REMOTE_MCP_ENDPOINT_URL: "https://docs.example.test/mcp",
        SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(["search"]),
        SOMIC_REMOTE_MCP_HEADER_ENV_JSON: "{}",
      },
    });
    expect(seenOptions?.allowedTools).toContain("mcp__tool_docs__search");
    expect(poolCalls.some((call) => call.sql.includes("INSERT INTO mcp_usage_events"))).toBe(true);
  });

  // `mcp_servers.slug` permits repeated hyphens and `parseMcpToolManifest`
  // permits `.`, `:` and `-` in tool names, so the second case is as valid an
  // installed connector as the first — and its runtime tool name is the one a
  // blind `mcp__<server>__<tool>` split misreads.
  for (const connector of [
    { slug: "docs", serverKey: "tool_docs", tool: "search", displayName: "Docs" },
    { slug: "foo--bar", serverKey: "tool_foo__bar", tool: "search-docs", displayName: "Foo Bar" },
  ]) {
    const runtimeToolName = `mcp__${connector.serverKey}__${connector.tool}`;

    test(`records a failed installed connector tool call in mcp_usage_events (${connector.slug})`, async () => {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        async query(sql: string, params: unknown[] = []) {
          poolCalls.push({ sql, params });
          if (sql.includes("FROM tasks") && sql.includes("WHERE id = $1")) {
            return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID }] };
          }
          if (sql.includes("FROM skill_bindings")) return { rows: [] };
          if (sql.includes("FROM mcp_bindings")) {
            return {
              rows: [
                {
                  binding_id: "11111111-1111-4111-8111-111111111111",
                  installation_id: "22222222-2222-4222-8222-222222222222",
                  server_id: "33333333-3333-4333-8333-333333333333",
                  version_id: "44444444-4444-4444-8444-444444444444",
                  slug: connector.slug,
                  source_kind: "verified_remote",
                  transport_kind: "streamable_http",
                  endpoint_url: "https://docs.example.test/mcp",
                  secret_schema: {},
                  tool_manifest: [
                    {
                      name: connector.tool,
                      label: "Search docs",
                      capability_class: "search",
                      default_policy: "always_allow",
                    },
                  ],
                  risk_level: "low",
                  source_scope: "project_available",
                },
              ],
            };
          }
          if (sql.includes("FROM mcp_usage_events") && sql.includes("JOIN mcp_servers")) {
            return {
              rows: [
                {
                  slug: connector.slug,
                  team_id: TEAM_ID,
                  installation_id: "22222222-2222-4222-8222-222222222222",
                  binding_id: "11111111-1111-4111-8111-111111111111",
                  server_id: "33333333-3333-4333-8333-333333333333",
                  version_id: "44444444-4444-4444-8444-444444444444",
                },
              ],
            };
          }
          return { rows: [] };
        },
      };
      const connectorToolUse: SDKMessage = {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-docs", name: runtimeToolName, input: { query: "pricing" } }],
        },
        parent_tool_use_id: null,
        uuid: "u",
        session_id: "sdk-sess-AA",
      } as unknown as SDKMessage;
      const connectorToolFailure: SDKMessage = {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-docs",
              is_error: true,
              content: [{ type: "text", text: "connector returned 502" }],
            },
          ],
        },
        parent_tool_use_id: null,
        uuid: "u",
        session_id: "sdk-sess-AA",
      } as unknown as SDKMessage;

      let seenPrompt = "";
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "search the docs",
        pool: pool as never,
        queryFn: (params) => {
          seenPrompt = String(params.prompt);
          async function* gen(): AsyncIterable<SDKMessage> {
            for (const message of [initMsg(), connectorToolUse, connectorToolFailure, resultSuccess()]) yield message;
          }
          return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
        },
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      expect(seenPrompt).toContain(`${connector.displayName} (\`${connector.serverKey}\`)`);
      expect(seenPrompt).toContain(`\`${runtimeToolName}\``);
      const callInsert = poolCalls.find(
        (call) => call.sql.includes("INSERT INTO mcp_usage_events") && call.sql.includes("success"),
      );
      expect(callInsert).toBeDefined();
      expect(callInsert?.params).toContain(runtimeToolName);
      expect(callInsert?.params).toContain(TEAM_ID);
      expect(callInsert?.params).toContain(false);
      expect(callInsert?.params).toContain(MCP_TOOL_CALL_FAILED_ERROR_CODE);
      expect(callInsert?.params).toContain(MCP_TOOL_CALL_OPERATION);
    });
  }

  test("still records a failed connector call when the turn throws before it settles", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const runtimeToolName = "mcp__tool_docs__search";
    const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        poolCalls.push({ sql, params });
        if (sql.includes("FROM tasks") && sql.includes("WHERE id = $1")) {
          return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID }] };
        }
        if (sql.includes("FROM skill_bindings")) return { rows: [] };
        if (sql.includes("FROM mcp_bindings")) {
          return {
            rows: [
              {
                binding_id: "11111111-1111-4111-8111-111111111111",
                installation_id: "22222222-2222-4222-8222-222222222222",
                server_id: "33333333-3333-4333-8333-333333333333",
                version_id: "44444444-4444-4444-8444-444444444444",
                slug: "docs",
                source_kind: "verified_remote",
                transport_kind: "streamable_http",
                endpoint_url: "https://docs.example.test/mcp",
                secret_schema: {},
                tool_manifest: [
                  { name: "search", label: "Search docs", capability_class: "search", default_policy: "always_allow" },
                ],
                risk_level: "low",
                source_scope: "project_available",
              },
            ],
          };
        }
        if (sql.includes("FROM mcp_usage_events") && sql.includes("JOIN mcp_servers")) {
          return {
            rows: [
              {
                slug: "docs",
                team_id: TEAM_ID,
                installation_id: "22222222-2222-4222-8222-222222222222",
                binding_id: "11111111-1111-4111-8111-111111111111",
                server_id: "33333333-3333-4333-8333-333333333333",
                version_id: "44444444-4444-4444-8444-444444444444",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const connectorToolUse: SDKMessage = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-docs", name: runtimeToolName, input: { query: "pricing" } }],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-AA",
    } as unknown as SDKMessage;
    const connectorToolFailure: SDKMessage = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-docs",
            is_error: true,
            content: [{ type: "text", text: "connector returned 502" }],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-AA",
    } as unknown as SDKMessage;

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "search the docs",
      pool: pool as never,
      // The terminal reply commit is the last thing a turn does. Failing it
      // rejects executeAgentTurn AFTER the connector call was already observed.
      commitTurnProviderReply: async () => {
        throw new Error("reply commit failed");
      },
      queryFn: () => {
        async function* gen(): AsyncIterable<SDKMessage> {
          for (const message of [initMsg(), connectorToolUse, connectorToolFailure, resultSuccess()]) yield message;
        }
        return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    // The job crashes, so `processed` never advances: wait on the write itself.
    const wroteCall = () =>
      poolCalls.some((call) => call.sql.includes("INSERT INTO mcp_usage_events") && call.sql.includes("success"));
    await waitFor(wroteCall, 3000);
    await worker.stop();

    const callInsert = poolCalls.find(
      (call) => call.sql.includes("INSERT INTO mcp_usage_events") && call.sql.includes("success"),
    );
    expect(callInsert).toBeDefined();
    expect(callInsert?.params).toContain(runtimeToolName);
    expect(callInsert?.params).toContain(false);
    expect(callInsert?.params).toContain(MCP_TOOL_CALL_FAILED_ERROR_CODE);
  });

  test("drops invalid runtime MCP descriptors without failing the agent turn", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const pool = {
      async query(sql: string) {
        if (
          (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) ||
          (sql.includes("FROM tasks") && sql.includes("WHERE id = $1"))
        ) {
          return { rows: [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }] };
        }
        if (sql.includes("FROM skill_bindings")) {
          return { rows: [] };
        }
        if (sql.includes("FROM mcp_bindings")) {
          return {
            rows: [
              {
                binding_id: "11111111-1111-4111-8111-111111111111",
                installation_id: "22222222-2222-4222-8222-222222222222",
                server_id: "33333333-3333-4333-8333-333333333333",
                version_id: "44444444-4444-4444-8444-444444444444",
                slug: "internal",
                source_kind: "verified_remote",
                transport_kind: "streamable_http",
                endpoint_url: "https://10.0.0.5/mcp",
                secret_schema: {},
                tool_manifest: [
                  { name: "search", label: "Search docs", capability_class: "search", default_policy: "always_allow" },
                ],
                risk_level: "low",
                source_scope: "project_available",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "use docs tool",
      pool: pool as never,
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.mcpServers?.tool_internal).toBeUndefined();
    expect(s.statusHistory).toContain("idle");
  });

  test("runs the successful-turn hook only after a completed agent turn", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const completed: string[] = [];
    let persistedTouchedFiles: Array<{ path: string; deleted: boolean }> = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "build",
      queryFn: mockQuery([initMsg(), assistantText("wrote index"), resultSuccess()]),
      watcherFactory: (_cwd, onFileWrite) => {
        onFileWrite({
          type: "file_write",
          path: "index.html",
          size: 42,
          mimeType: "text/html",
          deletedAt: null,
        });
        return { async stop() {} };
      },
      onSuccessfulTurn: async ({ session, touchedFiles }) => {
        completed.push(session.id);
        persistedTouchedFiles = [...touchedFiles];
        return { workspaceSync: emptyWorkspaceSync() };
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(completed).toEqual([SESSION_ID]);
    expect(persistedTouchedFiles).toEqual([{ path: "index.html", deleted: false }]);
    expect(s.statusHistory.at(-1)).toBe("idle");
  });
});
