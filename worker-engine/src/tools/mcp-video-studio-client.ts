/**
 * Sandbox-safe Video Studio MCP forwarder. It exposes the exact host schemas
 * while DB, Redis, task authorization, and provider credentials remain in the
 * worker broker.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { CANONICAL_VIDEO_GENERATE_TOOL_NAME, VIDEO_STUDIO_TOOL_NAMES } from "@/agent/capabilities/video-studio-tool.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { parseGeneratedMediaReceipt, VIDEO_STUDIO_LIST_TOOLS_ACTION } from "@/video-studio/agent-broker-contract.ts";
import { deliverBrokerGeneratedMedia, generatedMediaDeliveryFailure } from "@/video-studio/generated-media-delivery.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";
import {
  CANONICAL_VIDEO_GENERATE_TOOL_DESCRIPTION,
  VIDEO_STUDIO_TOOL_DESCRIPTIONS,
  VIDEO_STUDIO_TOOL_INPUT_SCHEMAS,
} from "./mcp-video-studio.ts";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} missing - in-sandbox Video Studio client spawn error`);
  return value;
}

const BROKER_URL = requireEnv("VIDEO_STUDIO_BROKER_URL");
const BROKER_TOKEN = requireEnv("VIDEO_STUDIO_BROKER_TOKEN");
const REQUEST_TIMEOUT_MS = 60_000;
export const CANONICAL_VIDEO_GENERATE_TIMEOUT_MS = 630_000;

function text(value: unknown, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function callBroker(action: string, input: unknown): Promise<{ ok: boolean; body: unknown }> {
  const response = await fetch(BROKER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${BROKER_TOKEN}`,
      ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID),
    },
    body: JSON.stringify({ action, input }),
    signal: AbortSignal.timeout(
      action === CANONICAL_VIDEO_GENERATE_TOOL_NAME ? CANONICAL_VIDEO_GENERATE_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
    ),
  });
  const raw = await response.text();
  const body = parseBrokerResponseBody(response, raw);
  // A success status with a body that is not JSON is no answer either.
  return { ok: response.ok && !isBrokerResponseFailure(body), body };
}

async function forward(action: string, input: unknown): Promise<ToolResult> {
  try {
    if (action === CANONICAL_VIDEO_GENERATE_TOOL_NAME) {
      requireEnv("SOMIC_TASK_CWD");
      requireEnv("SOMIC_SESSION_ID");
    }
    const result = await callBroker(action, input);
    if (result.ok && action === CANONICAL_VIDEO_GENERATE_TOOL_NAME) {
      const receipt = parseGeneratedMediaReceipt((result.body as Record<string, unknown>).delivery);
      try {
        await deliverBrokerGeneratedMedia(receipt, {
          brokerUrl: BROKER_URL,
          brokerToken: BROKER_TOKEN,
          sessionId: requireEnv("SOMIC_SESSION_ID"),
          workspaceCwd: requireEnv("SOMIC_TASK_CWD"),
        });
      } catch (error) {
        return text(generatedMediaDeliveryFailure(receipt, error), true);
      }
    }
    return text(result.body, !result.ok);
  } catch (error) {
    return text({ error: "video_studio_broker_unavailable", message: (error as Error).message }, true);
  }
}

type VideoStudioToolSurface = "canonical" | "legacy";

async function loadToolSurface(): Promise<VideoStudioToolSurface> {
  const result = await callBroker(VIDEO_STUDIO_LIST_TOOLS_ACTION, {});
  if (
    !result.ok ||
    !result.body ||
    typeof result.body !== "object" ||
    !Array.isArray((result.body as { tools?: unknown }).tools)
  ) {
    throw new Error("Video Studio broker refused the tools/list surface");
  }
  const tools = (result.body as { tools: unknown[] }).tools;
  if (tools.length === 1 && tools[0] === CANONICAL_VIDEO_GENERATE_TOOL_NAME) return "canonical";
  const legacyTools = Object.values(VIDEO_STUDIO_TOOL_NAMES);
  if (tools.length === legacyTools.length && legacyTools.every((tool, index) => tools[index] === tool)) return "legacy";
  throw new Error("Video Studio broker returned an unknown tools/list surface");
}

function registerTools(server: McpServer, surface: VideoStudioToolSurface): void {
  if (surface === "canonical") {
    server.tool(
      CANONICAL_VIDEO_GENERATE_TOOL_NAME,
      CANONICAL_VIDEO_GENERATE_TOOL_DESCRIPTION,
      VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.generateShot,
      (input) => forward(CANONICAL_VIDEO_GENERATE_TOOL_NAME, input),
    );
    return;
  }

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.inspectProject,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.inspectProject,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.inspectProject,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.inspectProject, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.previewComposition,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.previewComposition,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewComposition,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.previewComposition, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.saveComposition,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.saveComposition,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.saveComposition,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.saveComposition, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.previewEdit,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.previewEdit,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewEdit,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.previewEdit, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.applyEdit,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.applyEdit,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.applyEdit,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.applyEdit, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.runNode,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.runNode,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.runNode,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.runNode, input),
  );
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.exportSequence,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.exportSequence,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.exportSequence,
    (input) => forward(VIDEO_STUDIO_TOOL_NAMES.exportSequence, input),
  );
}

// Guard the stdio connect behind import.meta.main so merely importing the bundle
// (e.g. the snapshot-build load smoke) does not start broker discovery or a
// stdin/stdout server that would hang a non-interactive `import()`. When the
// sandbox spawns this bundle, the authenticated broker selects the exact tool
// surface before MCP tools/list can be served.
if (import.meta.main) {
  const main = async () => {
    const server = createStudioMcpServer({ name: "awesomic-video-studio", version: "2.0.0" });
    registerTools(server, await loadToolSurface());
    await server.connect(new StdioServerTransport());
    console.error("MCP Video Studio sandbox client started on stdio");
  };
  main().catch((err) => {
    console.error("[mcp-video-studio-client] failed to connect:", err);
    process.exit(1);
  });
}
