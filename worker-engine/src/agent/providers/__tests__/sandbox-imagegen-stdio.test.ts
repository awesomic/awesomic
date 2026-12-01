import { test as baseTest, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { loadRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { createChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAgentArtifactDiscoveryHandler } from "@/api/routes/agent-artifact-discovery.ts";
import { type AgentMessageQueue, createAgentMessageHandler } from "@/api/routes/agent-message.ts";
import { createCostAggregator } from "@/monitoring/cost-aggregator.ts";
import { createMcpUsageExtractor, mcpMediaUsageIdempotencyKey } from "@/monitoring/mcp-usage-extractor.ts";
import { createUsageStore } from "@/monitoring/usage-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE } from "@/runtime/runtime-wire.ts";
import { handleOpenRouterProxy } from "@/sandbox/proxy/handler.ts";
import { SlidingWindowRateLimiter } from "@/sandbox/proxy/rate-limit.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";
import { inSandboxMcpServers } from "../sandbox-mcp.ts";

const WORKER_ROOT = resolve(import.meta.dir, "../../../..");
const IMAGEGEN_ENTRYPOINT = join(WORKER_ROOT, "src/tools/mcp-imagegen.ts");
const ANCHORED_IMAGE_WRITER = join(WORKER_ROOT, "src/tools/imagegen/anchored-image-write.py");
const VIDEO_FIXTURE = join(WORKER_ROOT, "test-fixtures/video-studio/tiny.mp4");
const FIRST_FRAME_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function textPayload(result: unknown): Record<string, unknown> {
  if (
    !result ||
    typeof result !== "object" ||
    !("content" in result) ||
    !Array.isArray((result as { content: unknown }).content)
  ) {
    throw new Error("generate_video returned invalid content");
  }
  const content = (result as { content: unknown[] }).content;
  const text = content.find((part): part is { type: "text"; text: string } =>
    Boolean(
      part &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string",
    ),
  );
  if (!text) throw new Error("generate_video returned no text payload");
  return JSON.parse(text.text) as Record<string, unknown>;
}

// End-to-end through a real Postgres: it seeds a team, a task, and a session,
// then reads back the usage rows the broker wrote. Skip rather than fail when no
// database is reachable, the same gate the .db suites use.
const DB_AVAILABLE = await isDbReachable();
const test = DB_AVAILABLE ? baseTest : baseTest.skip;

/**
 * The subject here is imagegen stdio delivery, but the case reaches it through
 * the real POST /agent/message handler — which now refuses a route whose
 * provider has no usable credential, before anything is queued
 * (`model-capabilities/resolve-route.ts`, reason `auth_unavailable`). CI holds
 * no Codex key, so the fixture has to supply that fact or the case fails for a
 * reason it is not about. Presence only: `providerAuthAvailable` reads whether
 * the variable is set, never its value, and `agent-env.ts` keeps it out of any
 * child process.
 */
function withCodexCredential(): () => void {
  const KEY = "CODEX_API_KEY";
  if (process.env[KEY]) return () => {};
  process.env[KEY] = "sandbox-imagegen-stdio-test";
  return () => {
    delete process.env[KEY];
  };
}

test("the bundled sandbox imagegen MCP initializes over stdio and reaches Seedance through the broker", async () => {
  const restoreCodexCredential = withCodexCredential();
  const scratch = await mkdtemp(join(tmpdir(), "sandbox-imagegen-stdio-"));
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const workspace = join(scratch, taskId);
  const bundlePath = join(scratch, "mcp-imagegen.js");
  const firstFramePath = join(workspace, "inputs", "first.png");
  const videoBytes = await Bun.file(VIDEO_FIXTURE).arrayBuffer();
  const providerRequests: Array<{ method: string; path: string; authorization: string | null; body?: unknown }> = [];

  const built = await Bun.build({
    entrypoints: [IMAGEGEN_ENTRYPOINT],
    target: "bun",
    external: ["playwright-core"],
  });
  if (!built.success || !built.outputs[0]) {
    throw new Error(`failed to bundle imagegen MCP: ${built.logs.map(String).join("\n")}`);
  }
  await Bun.write(bundlePath, await built.outputs[0].arrayBuffer());
  await Bun.write(join(scratch, "anchored-image-write.py"), Bun.file(ANCHORED_IMAGE_WRITER));

  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.json() : undefined;
      providerRequests.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        authorization: req.headers.get("authorization"),
        body,
      });

      if (req.method === "POST" && url.pathname === "/api/v1/videos") {
        return Response.json({
          id: "job-stdio-1",
          polling_url: `${url.origin}/api/v1/videos/job-stdio-1`,
          status: "pending",
          generation_id: "gen-stdio-1",
        });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/videos/job-stdio-1") {
        return Response.json({
          id: "job-stdio-1",
          polling_url: `${url.origin}/api/v1/videos/job-stdio-1`,
          status: "completed",
          generation_id: "gen-stdio-1",
        });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/videos/job-stdio-1/content") {
        return new Response(videoBytes, { headers: { "Content-Type": "video/mp4" } });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/generation") {
        return Response.json({ data: { total_cost: 0.01, is_byok: false } });
      }
      return new Response("unexpected fake-provider request", { status: 404 });
    },
  });

  const proxyToken = issueSandboxToken(
    "sandbox-imagegen-stdio",
    "session-imagegen-stdio",
    RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
  );
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 });
  const providerOrigin = `http://127.0.0.1:${provider.port}`;
  const broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return handleOpenRouterProxy(req, {
        getApiKey: () => "fake-provider-key",
        rateLimiter: limiter,
        // The media-policy fence is a required dependency of every video
        // submit/read since Cursor routing was separated from Studio ImageGen
        // funding; without it the broker answers 503 IMAGE_POLICY_UNAVAILABLE
        // before touching the provider.
        resolveOpenRouterMediaPolicy: async ({ sessionId }) => {
          expect(sessionId).toBe("session-imagegen-stdio");
          return { kind: "standard", videoAllowed: true };
        },
        upstreamFetch: async (upstreamReq) => {
          const upstreamUrl = new URL(upstreamReq.url);
          const localUrl = `${providerOrigin}${upstreamUrl.pathname}${upstreamUrl.search}`;
          return fetch(localUrl, {
            method: upstreamReq.method,
            headers: upstreamReq.headers,
            body: ["GET", "HEAD"].includes(upstreamReq.method) ? undefined : await upstreamReq.arrayBuffer(),
            redirect: "manual",
          });
        },
      });
    },
  });

  const brokerOrigin = `http://127.0.0.1:${broker.port}`;
  let stderr = "";
  const client = new Client({ name: "sandbox-imagegen-stdio-test", version: "1.0.0" });
  const pool = await getTestPool();

  try {
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'seedance canary', $2)`, [
      teamId,
      `seedance-canary-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'local-only', 'seedance canary', $3)`,
      [userId, `seedance-canary-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, agent_provider)
       VALUES ($1, 'Local Seedance Fast canary', $2, $3, 'codex')`,
      [taskId, teamId, userId],
    );

    const queuedTurns: Array<Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0]> = [];
    const queue: AgentMessageQueue = {
      async enqueueAgentTurn(input) {
        queuedTurns.push(input);
      },
    };
    const sessionStore = createAgentSessionStore(pool);
    const authContext: AuthContext = {
      userId,
      email: `seedance-canary-${userId}@test.local`,
      name: "seedance canary",
      userRole: "user",
      sessionToken: "local-canary",
      teamId,
      teamName: "seedance canary",
      teamRole: "member",
    };
    const canaryPrompt =
      "Call `mcp__imagegen__generate_video` exactly once with model `bytedance/seedance-2.0-fast`, first_frame `inputs/first.png`, seconds `4`, and size `auto`. Do not retry.";
    const messageHandler = createAgentMessageHandler(pool, sessionStore, queue, createChatEventBus(), {
      artifactsRoot: scratch,
    });
    const acceptedResponse = await messageHandler(
      new Request("http://studio.localhost/agent/message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task_id: taskId,
          content: canaryPrompt,
          provider: "codex",
          model: "gpt-6.1-sol",
          video_model: "bytedance/seedance-2.0-fast",
        }),
      }),
      authContext,
    );
    expect(acceptedResponse.status).toBe(202);
    const accepted = (await acceptedResponse.json()) as { sessionId: string };
    const sessionId = accepted.sessionId;
    expect(queuedTurns).toHaveLength(1);
    expect(queuedTurns[0]).toMatchObject({
      sessionId,
      taskId,
      model: "gpt-6.1-sol",
      videoModel: "bytedance/seedance-2.0-fast",
    });
    const claimedSession = await sessionStore.getById(sessionId);
    expect(claimedSession).toMatchObject({
      provider: "codex",
      requested_model: "gpt-6.1-sol",
      cwd_path: workspace,
    });

    await mkdir(join(workspace, "inputs"), { recursive: true });
    await writeFile(firstFramePath, FIRST_FRAME_BYTES);
    const runtimeConfig = await loadRuntimeCapabilityConfig({
      sessionId,
      taskId,
      cwdPath: workspace,
      workerRoot: WORKER_ROOT,
      provider: "codex",
    });
    expect(runtimeConfig.allowedTools).toContain("mcp__imagegen__generate_video");
    expect(runtimeConfig.mcpServers?.imagegen).toBeDefined();
    const mapped = inSandboxMcpServers(runtimeConfig.mcpServers, {
      cwd: workspace,
      proxyBaseUrl: `${brokerOrigin}/`,
      proxyTokens: {
        llmOpenai: "unused",
        llmAnthropic: "unused",
        llmCursor: "unused",
        llmOpenrouter: "unused",
        openrouterImage: proxyToken,
        templatesRag: "unused",
        videoStudio: "unused",
        appRuntime: "unused",
      },
    });
    const mappedImagegen = mapped.imagegen as { env: Record<string, string> };
    expect(mappedImagegen.env).toMatchObject({
      OPENROUTER_BASE_URL: `${brokerOrigin}/proxy/openrouter/api/v1`,
      OPENROUTER_API_KEY: proxyToken,
      SOMIC_TASK_CWD: workspace,
    });
    const allowedImagegenEnv = new Set([
      "OPENROUTER_BASE_URL",
      "OPENROUTER_API_KEY",
      "SOMIC_TASK_CWD",
      "IMAGE_GEN_MODEL",
      "VIDEO_GEN_MODEL",
    ]);
    expect(Object.keys(mappedImagegen.env).every((key) => allowedImagegenEnv.has(key))).toBe(true);
    for (const forbidden of [
      "DATABASE_URL",
      "VERCEL_TOKEN",
      "ANTHROPIC_API_KEY",
      "IMAGEROUTER_API_KEY",
      "USER_SECRET",
    ]) {
      expect(mappedImagegen.env[forbidden]).toBeUndefined();
    }

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bundlePath],
      cwd: workspace,
      env: mappedImagegen.env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-8_000);
    });

    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe("awesomic-imagegen");

    const tools = await client.listTools(undefined, { timeout: 30_000 });
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["generate_image", "edit_image", "generate_video"]),
    );

    const result = await client.callTool(
      {
        name: "generate_video",
        arguments: {
          prompt: "Animate the synthetic frame",
          model: "bytedance/seedance-2.0-fast",
          first_frame: "inputs/first.png",
          seconds: 4,
          size: "auto",
        },
      },
      undefined,
      { timeout: 30_000 },
    );
    expect(result.isError, stderr).not.toBe(true);

    const payload = textPayload(result);
    expect(payload).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      cost_usd: 0.01,
      duration_seconds: 4,
      openrouter_job_id: "job-stdio-1",
      openrouter_generation_id: "gen-stdio-1",
      submit_count: 1,
      poll_count: 1,
    });
    expect(typeof payload.url).toBe("string");
    expect(await Bun.file(join(workspace, String(payload.url))).exists()).toBe(true);
    expect((await Bun.file(join(workspace, String(payload.url))).arrayBuffer()).byteLength).toBeGreaterThan(0);

    const submit = providerRequests.find((request) => request.method === "POST");
    expect(submit).toMatchObject({
      path: "/api/v1/videos",
      authorization: "Bearer fake-provider-key",
    });
    expect(submit?.body).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      prompt: "Animate the synthetic frame",
      duration: 4,
      resolution: "720p",
      frame_images: [
        {
          frame_type: "first_frame",
          type: "image_url",
          image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
        },
      ],
    });
    expect(providerRequests.map((request) => request.path)).toEqual([
      "/api/v1/videos",
      "/api/v1/videos/job-stdio-1",
      "/api/v1/videos/job-stdio-1/content?index=0",
      "/api/v1/generation?id=gen-stdio-1",
    ]);
    expect(providerRequests.every((request) => request.authorization === "Bearer fake-provider-key")).toBe(true);
    expect(JSON.stringify(providerRequests)).not.toContain(proxyToken);

    const toolUseId = "local-seedance-canary-tool-use";
    const toolUseSeq = (await sessionStore.latestSeq(sessionId)) + 1;
    const toolUseEnvelope = {
      id: randomUUID(),
      session_id: sessionId,
      seq: toolUseSeq,
      role: "assistant" as const,
      message_type: "tool_use" as const,
      content: {
        type: "tool_use" as const,
        toolName: "mcp__imagegen__generate_video",
        toolUseId,
        input: {
          model: "bytedance/seedance-2.0-fast",
          first_frame: "inputs/first.png",
          seconds: 4,
          size: "auto",
          prompt: "Animate the synthetic frame",
        },
      },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    const toolResultEnvelope = {
      id: randomUUID(),
      session_id: sessionId,
      seq: toolUseSeq + 1,
      role: "user" as const,
      message_type: "tool_result" as const,
      content: {
        type: "tool_result" as const,
        toolUseId,
        output: result.content,
        isError: false,
      },
      parent_id: toolUseEnvelope.id,
      subagent_id: null,
      created_at: new Date(),
    };
    await sessionStore.appendMessage(toolUseEnvelope);
    await sessionStore.appendMessage(toolResultEnvelope);

    const usageExtractor = createMcpUsageExtractor({ videoFallbackUsd: 0.75 });
    expect(usageExtractor.observe(toolUseEnvelope)).toEqual([]);
    const extracted = usageExtractor.observe(toolResultEnvelope);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      costUsd: 0.01,
      costSource: "provider",
      type: "video_gen",
      toolUseId,
      jobIdPresent: true,
      submitCount: 1,
    });

    const usageStore = createUsageStore(pool);
    const aggregator = createCostAggregator(usageStore);
    const usage = extracted[0];
    if (!usage) throw new Error("local Seedance canary did not extract video usage");
    const occurrenceKey = mcpMediaUsageIdempotencyKey(sessionId, toolUseId);
    const record = () =>
      new Promise<boolean>((resolveOutcome) => {
        aggregator.recordImageGenCost(sessionId, usage.model, usage.costUsd, { sessionId }, "video_gen", {
          idempotencyKey: occurrenceKey,
          costUsdSource: usage.costSource,
          onPersistenceOutcome: resolveOutcome,
        });
      });
    expect(await record()).toBe(true);
    expect(await record()).toBe(true);

    const persisted = await pool.query<{
      model: string;
      cost_usd: string;
      cost_usd_source: string;
      idempotency_key: string;
    }>(
      `SELECT model, cost_usd::text, cost_usd_source, idempotency_key
         FROM usage_records
        WHERE session_id = $1 AND type = 'video_gen'`,
      [sessionId],
    );
    expect(persisted.rows).toEqual([
      {
        model: "bytedance/seedance-2.0-fast",
        cost_usd: "0.010000",
        cost_usd_source: "provider",
        idempotency_key: occurrenceKey,
      },
    ]);
    expect(providerRequests.filter((request) => request.method === "POST")).toHaveLength(1);

    const transcript = await sessionStore.loadMessages(sessionId);
    const toolTranscript = transcript.filter((message) => ["tool_use", "tool_result"].includes(message.message_type));
    expect(toolTranscript.map((message) => message.message_type)).toEqual(["tool_use", "tool_result"]);
    expect(toolTranscript[0]?.content).toEqual(toolUseEnvelope.content);
    expect(toolTranscript[1]?.content).toEqual(toolResultEnvelope.content);

    const artifactHandler = createAgentArtifactDiscoveryHandler(pool, sessionStore);
    const artifactResponse = await artifactHandler(
      new Request(`http://studio.localhost/agent/sessions/${sessionId}/artifacts`),
      sessionId,
      authContext,
    );
    expect(artifactResponse.status).toBe(200);
    const discovered = (await artifactResponse.json()) as {
      downloads: Array<{ path: string; mimeType: string; size: number }>;
    };
    // The file card is deliberately absent here. This server runs confined to the
    // project tree every chat of the project shares, so it cannot name the chat
    // that ordered the video; registering from here put the card on whichever
    // chat happened to be read next. The worker registers it against the ordering
    // chat once the turn's workspace settles, and that side is covered by
    // `agent/__tests__/video-artifact-manifest.test.ts`. What this test still
    // owns is that the MCP produced and stored the video at all.
    expect(discovered.downloads.some((download) => download.path === payload.url)).toBe(false);
  } finally {
    await client.close().catch(() => {});
    broker.stop(true);
    provider.stop(true);
    revokeSandboxToken(proxyToken);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]).catch(() => {});
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
    restoreCodexCredential();
  }
}, 45_000);
