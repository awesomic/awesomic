/**
 * SDK Message → AgentEventEnvelope mapping.
 *
 * The Claude Agent SDK emits a typed stream (`SDKMessage`) per turn. We
 * fan each message into one-or-more `AgentEventEnvelope` rows that get
 * persisted to `agent_messages` and broadcast over SSE.
 *
 * One SDK message can produce multiple events because an `assistant`
 * message has a `content` array of blocks (text + thinking + tool_use).
 * Each block becomes its own envelope so the UI can render them as
 * separate cards.
 *
 * `parentId` threads `tool_result` envelopes back to their `tool_use`
 * envelope. The mapping is keyed by `tool_use.id` (SDK's identifier) →
 * the envelope `id` we minted for the tool_use row. The caller owns the
 * `Map` so it persists across SDK messages within a single turn.
 *
 * Subagent events flow the same way; the SDK sets `parent_tool_use_id`
 * on subagent assistant messages so we tag them with `subagentId`. The
 * `system/task_started` / `system/task_notification` SDK messages drive
 * the `sub_agent` lifecycle envelopes.
 *
 * `file_write` events are emitted by `agent/workspace.ts` (FS watcher),
 * NOT by this module — Read/Edit/Write tool_use blocks are accompanied
 * by FS changes the watcher sees directly. That avoids double-counting
 * when a subagent writes a file (its `Write` tool_use happens in the
 * subagent transcript, but the FS change is visible only once).
 */

import { randomUUID } from "node:crypto";
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKSystemMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { AgentEventEnvelope, AgentEventPayload, AgentEventType } from "@/shared/types/events.ts";

export interface MapContext {
  /** UUID of the row in `agent_sessions` this event belongs to. */
  sessionId: string;
  /** Monotonic counter — must return strictly increasing integers per call. */
  nextSeq: () => number;
  /**
   * SDK tool_use.id → minted envelope.id. Caller owns it; populated when we
   * emit a `tool_use` envelope; consumed when we emit a `tool_result`.
   */
  toolUseParents: Map<string, string>;
  /** Optional clock injection for deterministic tests. */
  now?: () => Date;
}

const DEFAULT_NOW = (): Date => new Date();

interface BlockText {
  type: "text";
  text: string;
}
interface BlockThinking {
  type: "thinking";
  thinking: string;
}
interface BlockToolUse {
  type: "tool_use" | "mcp_tool_use" | "server_tool_use";
  id: string;
  name: string;
  input: unknown;
}
interface BlockToolResult {
  type: "tool_result";
  tool_use_id: string;
  content?: unknown;
  is_error?: boolean;
}
type RecognizedBlock = BlockText | BlockThinking | BlockToolUse | BlockToolResult;

function recognizedBlocks(content: unknown): RecognizedBlock[] {
  if (!Array.isArray(content)) return [];
  const out: RecognizedBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, unknown>;
    const t = block.type;
    if (t === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (t === "thinking" && typeof block.thinking === "string") {
      out.push({ type: "thinking", thinking: block.thinking });
    } else if (
      (t === "tool_use" || t === "mcp_tool_use" || t === "server_tool_use") &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      out.push({ type: t, id: block.id, name: block.name, input: block.input });
    } else if (t === "tool_result" && typeof block.tool_use_id === "string") {
      out.push({
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        content: block.content,
        is_error: typeof block.is_error === "boolean" ? block.is_error : false,
      });
    }
  }
  return out;
}

function envelope(
  ctx: MapContext,
  args: {
    role: AgentEventEnvelope["role"];
    type: AgentEventType;
    content: AgentEventPayload;
    parentId?: string | null;
    subagentId?: string | null;
  },
): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: ctx.sessionId,
    seq: ctx.nextSeq(),
    role: args.role,
    message_type: args.type,
    content: args.content,
    parent_id: args.parentId ?? null,
    subagent_id: args.subagentId ?? null,
    created_at: (ctx.now ?? DEFAULT_NOW)(),
  };
}

function mapAssistantMessage(msg: SDKAssistantMessage, ctx: MapContext): AgentEventEnvelope[] {
  const subagentId = msg.parent_tool_use_id ?? undefined;
  const blocks = recognizedBlocks(msg.message?.content);
  const events: AgentEventEnvelope[] = [];

  for (const block of blocks) {
    if (block.type === "text" && block.text.trim().length > 0) {
      events.push(
        envelope(ctx, {
          role: "assistant",
          type: "message",
          content: { type: "message", role: "assistant", text: block.text, subagentId },
          subagentId,
        }),
      );
    } else if (block.type === "thinking" && block.thinking.trim().length > 0) {
      events.push(
        envelope(ctx, {
          role: "assistant",
          type: "thinking",
          content: { type: "thinking", text: block.thinking, subagentId },
          subagentId,
        }),
      );
    } else if (block.type === "tool_use" || block.type === "mcp_tool_use" || block.type === "server_tool_use") {
      const env = envelope(ctx, {
        role: "assistant",
        type: "tool_use",
        content: {
          type: "tool_use",
          toolName: block.name,
          toolUseId: block.id,
          input: block.input,
          subagentId,
        },
        subagentId,
      });
      ctx.toolUseParents.set(block.id, env.id);
      events.push(env);
    }
  }

  if (msg.error) {
    events.push(
      envelope(ctx, {
        role: "assistant",
        type: "error",
        content: {
          type: "error",
          message: msg.error,
          recoverable: msg.error === "rate_limit" || msg.error === "server_error",
        },
        subagentId,
      }),
    );
  }

  return events;
}

function mapUserMessage(msg: SDKUserMessage, ctx: MapContext): AgentEventEnvelope[] {
  const subagentId = msg.parent_tool_use_id ?? undefined;
  const content = msg.message?.content;

  // String content is a synthetic user prompt the orchestrator injected;
  // we don't echo it — the API layer already persisted the user's
  // outgoing message before query() resumed.
  if (typeof content === "string") return [];

  const blocks = recognizedBlocks(content);
  const events: AgentEventEnvelope[] = [];
  for (const block of blocks) {
    if (block.type === "tool_result") {
      const parentId = ctx.toolUseParents.get(block.tool_use_id) ?? null;
      const out = stringifyToolResultContent(block.content);
      events.push(
        envelope(ctx, {
          role: "tool",
          type: "tool_result",
          content: {
            type: "tool_result",
            toolUseId: block.tool_use_id,
            output: out,
            isError: Boolean(block.is_error),
            subagentId,
          },
          parentId,
          subagentId,
        }),
      );
    }
  }
  return events;
}

function stringifyToolResultContent(content: unknown): unknown {
  // SDK shapes vary: string | { type: "text", text } | { type: "image", source } | array of those.
  // We persist as-is when it's JSON-serializable; otherwise stringify.
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return null;
  try {
    JSON.stringify(content);
    return content;
  } catch {
    return String(content);
  }
}

function mapSystemMessage(msg: SDKSystemMessage, ctx: MapContext): AgentEventEnvelope[] {
  if (msg.subtype !== "init") return [];
  return [
    envelope(ctx, {
      role: "system",
      type: "lifecycle",
      content: { type: "lifecycle", status: "running" },
    }),
  ];
}

function mapResultMessage(msg: SDKResultMessage, ctx: MapContext): AgentEventEnvelope[] {
  const isError = msg.subtype !== "success";
  return [
    envelope(ctx, {
      role: "system",
      type: "lifecycle",
      content: { type: "lifecycle", status: isError ? "error" : "idle" },
    }),
  ];
}

function mapTaskStarted(msg: SDKTaskStartedMessage, ctx: MapContext): AgentEventEnvelope[] {
  // SDK does not expose the subagent's `name` field on this message — the
  // Task tool's input.subagent_type lives on the parent assistant
  // tool_use envelope. We surface `description` here (the human-readable
  // task summary, e.g. "Research SaaS pricing pages") and let the UI
  // resolve the actual agent slug by walking back to the tool_use entry.
  return [
    envelope(ctx, {
      role: "system",
      type: "sub_agent",
      content: {
        type: "sub_agent",
        kind: "started",
        agentName: msg.description || msg.workflow_name || msg.task_type || "task",
        subagentId: msg.task_id,
      },
      subagentId: msg.task_id,
    }),
  ];
}

function mapTaskNotification(msg: SDKTaskNotificationMessage, ctx: MapContext): AgentEventEnvelope[] {
  const kind = msg.status === "completed" ? "completed" : "errored";
  return [
    envelope(ctx, {
      role: "system",
      type: "sub_agent",
      content: {
        type: "sub_agent",
        kind,
        // agent_name isn't on the notification; downstream UI looks it up
        // from the matching `sub_agent: started` envelope.
        agentName: "",
        subagentId: msg.task_id,
      },
      subagentId: msg.task_id,
    }),
  ];
}

export function mapSdkMessageToEvents(msg: SDKMessage, ctx: MapContext): AgentEventEnvelope[] {
  switch (msg.type) {
    case "assistant":
      return mapAssistantMessage(msg, ctx);
    case "user":
      return mapUserMessage(msg, ctx);
    case "system":
      // SDK system messages share a discriminant — branch on subtype.
      if ("subtype" in msg) {
        switch (msg.subtype) {
          case "init":
            return mapSystemMessage(msg as SDKSystemMessage, ctx);
          case "task_started":
            return mapTaskStarted(msg as unknown as SDKTaskStartedMessage, ctx);
          case "task_notification":
            return mapTaskNotification(msg as unknown as SDKTaskNotificationMessage, ctx);
          default:
            return [];
        }
      }
      return [];
    case "result":
      return mapResultMessage(msg, ctx);
    default:
      return [];
  }
}

/** Build a fresh `MapContext` for one query() turn. */
export function newMapContext(sessionId: string, startSeq = 0): MapContext {
  let seq = startSeq;
  return {
    sessionId,
    nextSeq: () => ++seq,
    toolUseParents: new Map(),
  };
}
