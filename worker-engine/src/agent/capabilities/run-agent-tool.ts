/**
 * The `agents` MCP server: `run_agent`, which starts another agent as a
 * sub-agent of this turn (contract: `agent/run-agent/contract.ts`).
 *
 * The same server definition runs in-process for host-SDK Claude and behind the
 * studio-tools broker for every sandboxed provider; host Codex/OpenCode get the
 * stdio wrapper in `src/tools/mcp-agents.ts`. Every transport calls the one
 * `RunAgentCaller`, which finds the worker that owns the live turn.
 */

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { STUDIO_EFFORTS } from "@/agent/model-capabilities/types.ts";
import {
  isRunAgentWait,
  parseRunAgentCall,
  RUN_AGENT_AGENTS,
  RUN_AGENT_ARGUMENT_DESCRIPTIONS,
  RUN_AGENT_ID_MAX,
  RUN_AGENT_MCP_SERVER,
  RUN_AGENT_PROMPT_MAX,
  RUN_AGENT_TOOL_DESCRIPTION,
  RUN_AGENT_TOOL_NAME,
  runAgentToolResult,
} from "@/agent/run-agent/contract.ts";
import type { RunAgentCaller, RunAgentTurnScope } from "@/agent/run-agent/cross-worker.ts";
import { guideSdkTool } from "./tool-argument-guide.ts";

/**
 * How often a long call over HTTP sends a progress note. Bytes on the stream keep
 * the proxies in between (Cloudflare's 100 s read timeout) and the agent's CLI from
 * taking a child that is still working for a dead call. The worker's own 255 s clock
 * ignores bytes; the call is an event stream, which `api/server-listen.ts` takes off it.
 * The first note goes out at once, so a wait's stream carries a resumable event id
 * from its first moment (`RunAgentWaitNamer`).
 */
export const RUN_AGENT_KEEPALIVE_MS = 20_000;

/** One wait, as the MCP call that carries it names it. */
export interface RunAgentWaitRef {
  /** The JSON-RPC id of the `tools/call` the client is waiting on. */
  requestId: string | number;
  agentId: string;
  /** The client's progress token for that call; null when it sent none. */
  progressToken: string | number | null;
}

/**
 * Told which wait a call is, before its first progress note, so the HTTP
 * broker can give the call's events ids that resume it
 * (`sandbox/proxy/run-agent-wait-resume.ts`). Returns how many events the
 * wait's stream already delivered (0 unless this call resumes it), so its
 * progress keeps increasing.
 */
export type RunAgentWaitNamer = (wait: RunAgentWaitRef) => number;

interface RequestExtra {
  requestId?: string | number;
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;
}

function requestExtra(extra: unknown): RequestExtra {
  return extra && typeof extra === "object" ? (extra as RequestExtra) : {};
}

function startKeepalive(extra: RequestExtra, intervalMs: number, beatsBefore: number): () => void {
  const send = extra.sendNotification;
  if (!send) return () => undefined;
  const progressToken = extra._meta?.progressToken;
  let beats = beatsBefore;
  const beat = () => {
    beats += 1;
    const notification =
      progressToken !== undefined
        ? { method: "notifications/progress", params: { progressToken, progress: beats, message: "sub-agent running" } }
        : {
            method: "notifications/message",
            params: { level: "info", logger: RUN_AGENT_TOOL_NAME, data: "sub-agent running" },
          };
    void send(notification).catch(() => undefined);
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function anySignal(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return present.length === 0 ? new AbortController().signal : AbortSignal.any(present);
}

/**
 * The `agents` server for one turn. `scope` is server-derived (the inline
 * closure, or the broker's signed token); nothing in the tool input selects a
 * turn. `keepaliveMs` and `nameWait` are set by the HTTP broker, whose
 * response streams and can be resumed.
 */
export function createRunAgentMcpServer(
  caller: RunAgentCaller,
  scope: RunAgentTurnScope,
  signal: AbortSignal,
  options: { keepaliveMs?: number; nameWait?: RunAgentWaitNamer } = {},
) {
  const server = createSdkMcpServer({
    name: RUN_AGENT_MCP_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: [
      tool(
        RUN_AGENT_TOOL_NAME,
        RUN_AGENT_TOOL_DESCRIPTION,
        {
          agent_id: z
            .string()
            .min(1)
            .max(RUN_AGENT_ID_MAX)
            .optional()
            .describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.agent_id),
          model: z.string().min(1).max(120).optional().describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.model),
          agent: z.enum(RUN_AGENT_AGENTS).optional().describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.agent),
          prompt: z
            .string()
            .min(1)
            .max(RUN_AGENT_PROMPT_MAX)
            .optional()
            .describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.prompt),
          effort: z.enum(STUDIO_EFFORTS).optional().describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.effort),
          isolated: z.boolean().optional().describe(RUN_AGENT_ARGUMENT_DESCRIPTIONS.isolated),
        },
        async (args, rawExtra) => {
          const parsed = parseRunAgentCall(args);
          if (!parsed.ok) return runAgentToolResult({ ok: false, error: parsed.error });
          const extra = requestExtra(rawExtra);
          const beatsBefore =
            options.nameWait && isRunAgentWait(parsed.value) && extra.requestId !== undefined
              ? options.nameWait({
                  requestId: extra.requestId,
                  agentId: parsed.value.agent_id,
                  progressToken: extra._meta?.progressToken ?? null,
                })
              : 0;
          const stopKeepalive =
            options.keepaliveMs !== undefined
              ? startKeepalive(extra, options.keepaliveMs, beatsBefore)
              : () => undefined;
          try {
            return runAgentToolResult(await caller.call(scope, parsed.value, anySignal([signal, extra.signal])));
          } finally {
            stopKeepalive();
          }
        },
        { alwaysLoad: true },
      ),
    ].map(guideSdkTool),
  });
  // A progress note without a progress token is a log message; declare the capability so it may be sent.
  if (options.keepaliveMs !== undefined) (server.instance as McpServer).server.registerCapabilities({ logging: {} });
  return server;
}
