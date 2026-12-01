import { randomUUID } from "node:crypto";
import {
  contextObservedEvent,
  type NormalizedEvent,
  requestPromptTokens,
  type TokenUsage,
} from "../normalized-event.ts";

export interface OpenCodeEventMapperOptions {
  model?: string;
  state?: OpenCodeEventMapperState;
  /**
   * Names of the MCP servers wired into this run. OpenCode flattens an MCP tool
   * to `<server>_<tool>` (e.g. `imagegen_edit_image`); Studio consumers expect the
   * canonical `mcp__<server>__<tool>` that Claude/Codex emit. Used to canonicalize.
   */
  mcpServerNames?: readonly string[];
}

export interface OpenCodeEventMapperState {
  emittedToolUseIds: Set<string>;
  emittedReasoningKeys?: Set<string>;
  /** The run's own session — the first session id seen. A `task` subagent's child session reports under another id. */
  rootSessionId?: string;
}

/**
 * The session id carried on a `run --format json` part event (step_start / text
 * / step_finish / error all carry a top-level `sessionID`). The CLI emits NO
 * session-typed event in this mode, so this is the only way the adapter can
 * learn the id of a session the CLI just created — without it a fresh session
 * is never persisted, resume never engages, and a stale foreign id would
 * self-heal on every turn instead of once (mirrors codex `thread.started`).
 */
export function sessionIdFromOpenCodeEvent(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as Record<string, unknown>;
  return stringOrNull(event.sessionID ?? event.session_id ?? event.sessionId);
}

export function mapOpenCodeJsonEvent(raw: unknown, options: OpenCodeEventMapperOptions = {}): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const event = raw as Record<string, unknown>;
  const part = isRecord(event.part) ? event.part : {};
  const eventType = String(event.type ?? event.event ?? "");
  const partType = String(part.type ?? "");
  const type = eventType && eventType !== "part" ? eventType : partType;
  const events: NormalizedEvent[] = [];
  if (options.state && options.state.rootSessionId === undefined) {
    options.state.rootSessionId = sessionIdFromOpenCodeEvent(event) ?? undefined;
  }

  if (["session.started", "session.created", "session.start", "session"].includes(type)) {
    return [
      {
        type: "session.started",
        provider: "opencode",
        providerSessionId: stringOrNull(event.sessionID ?? event.session_id ?? event.sessionId ?? event.id),
        model: modelFromEvent(event, options.model),
      },
    ];
  }

  if (["session.completed", "session.complete", "turn.completed", "done"].includes(type)) {
    return [
      {
        type: "session.completed",
        model: modelFromEvent(event, options.model),
        usage: usageFromEvent(event),
        costUsd: costFromEvent(event),
      },
    ];
  }

  if (["session.error", "turn.failed", "error"].includes(type)) {
    const providerMessage = errorMessage(event);
    return [
      {
        type: "session.error",
        message: providerMessage ?? "OpenCode turn failed",
        recoverable: false,
        ...(providerMessage ? { providerOrigin: true as const } : {}),
        model: modelFromEvent(event, options.model),
        usage: usageFromEvent(event),
        costUsd: costFromEvent(event),
      },
    ];
  }

  if (["step-finish", "step_finish"].includes(type)) {
    const usage = usageFromEvent(event);
    const costUsd = costFromEvent(event);
    const usageDeltaId = stringOrUndefined(part.id ?? event.id);
    if (!usage) return [];
    // One step is one model request, so its usage is that request's whole
    // prompt — but only the root session's steps describe the run's context.
    const sessionId = sessionIdFromOpenCodeEvent(event);
    const rootSessionId = options.state?.rootSessionId;
    const isRootStep = !sessionId || !rootSessionId || sessionId === rootSessionId;
    return [
      {
        type: "usage.delta",
        usage,
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(usageDeltaId ? { usageDeltaId } : {}),
        model: modelFromEvent(event, options.model),
      },
      ...(isRootStep ? contextObservedEvent(requestPromptTokens(usage)) : []),
    ];
  }

  // `text` is OpenCode's TextPart — the assistant-text part emitted by
  // `run --format json`; the dotted variants cover enveloped/aliased streams.
  if (["message", "assistant.message", "message.completed", "message.updated", "text"].includes(type)) {
    const text = textFromEvent(event);
    if (!text) return [];
    return [{ type: "message", role: "assistant", text, model: modelFromEvent(event, options.model) }];
  }

  if (["thinking", "reasoning", "reasoning.completed"].includes(type)) {
    const text = textFromEvent(event);
    return text ? [{ type: "thinking", text }] : [];
  }

  if (["tool", "tool.start", "tool.started", "tool_use"].includes(type)) {
    events.push(...thinkingFromReasoningDetails(event, options.state));
    events.push(...toolEventsFromPart(event, part, options.state, options.mcpServerNames));
    return events;
  }

  if (["tool.result", "tool.completed", "tool_result"].includes(type)) {
    return [
      {
        type: "tool_result",
        toolUseId: String(event.toolUseId ?? event.tool_use_id ?? event.id ?? ""),
        output: event.output ?? event.result ?? null,
        isError: Boolean(event.isError ?? event.is_error ?? event.error),
      },
    ];
  }

  return [];
}

function toolEventsFromPart(
  event: Record<string, unknown>,
  part: Record<string, unknown>,
  state: OpenCodeEventMapperState | undefined,
  mcpServerNames: readonly string[] | undefined,
): NormalizedEvent[] {
  const rawToolName = String(part.tool ?? part.name ?? event.tool ?? event.toolName ?? event.tool_name ?? "tool");
  const toolName = canonicalizeOpenCodeMcpToolName(rawToolName, mcpServerNames);
  const stableId = part.callID ?? part.call_id ?? part.id ?? event.toolUseId ?? event.tool_use_id ?? event.id;
  const toolUseId = String(stableId ?? randomUUID());
  const toolState = isRecord(part.state) ? part.state : {};
  const input = toolState.input ?? part.input ?? event.input ?? event.arguments ?? {};
  const status = String(toolState.status ?? part.status ?? event.status ?? "").toLowerCase();
  const output = toolState.output ?? toolState.result ?? part.output ?? event.output ?? event.result ?? null;

  const events: NormalizedEvent[] = [];
  const emitToolUse = () => {
    if (state?.emittedToolUseIds.has(toolUseId)) return;
    state?.emittedToolUseIds.add(toolUseId);
    events.push({ type: "tool_use", toolName, toolUseId, input });
  };

  if (status === "completed" || status === "error") {
    emitToolUse();
    events.push({
      type: "tool_result",
      toolUseId,
      output: status === "error" ? (toolState.error ?? output) : output,
      isError: status === "error" || Boolean(event.isError ?? event.is_error ?? event.error),
    });
    return events;
  }

  // A running call without a stable id could never be paired with its later
  // result (a fresh id each event), so it surfaces once, completed, above.
  if (stableId === undefined || stableId === null) return events;
  emitToolUse();
  return events;
}

/**
 * Rewrite an OpenCode-flattened MCP tool name (`<server>_<tool>`) to the canonical
 * `mcp__<server>__<tool>` that Studio consumers match on (usage billing, structured
 * quality receipts, runtime-config, cursor routing). Built-in tools (read/bash/glob/…) and
 * already-canonical names pass through. Matched by known server names (longest wins)
 * because OpenCode does not carry the server separately (Codex does, via item.server).
 */
export function canonicalizeOpenCodeMcpToolName(
  toolName: string,
  mcpServerNames: readonly string[] | undefined,
): string {
  if (!mcpServerNames || mcpServerNames.length === 0 || toolName.startsWith("mcp__")) return toolName;
  let matched: string | null = null;
  for (const server of mcpServerNames) {
    if (server && toolName.startsWith(`${server}_`) && (matched === null || server.length > matched.length)) {
      matched = server;
    }
  }
  return matched ? `mcp__${matched}__${toolName.slice(matched.length + 1)}` : toolName;
}

function thinkingFromReasoningDetails(
  event: Record<string, unknown>,
  state: OpenCodeEventMapperState | undefined,
): NormalizedEvent[] {
  const part = isRecord(event.part) ? event.part : {};
  const metadata = isRecord(part.metadata) ? part.metadata : isRecord(event.metadata) ? event.metadata : {};
  const openrouter = isRecord(metadata.openrouter) ? metadata.openrouter : {};
  const details = Array.isArray(openrouter.reasoning_details) ? openrouter.reasoning_details : [];
  const events: NormalizedEvent[] = [];
  for (const [index, detail] of details.entries()) {
    if (!isRecord(detail) || typeof detail.text !== "string" || detail.text.trim().length === 0) continue;
    const key = `${event.sessionID ?? event.session_id ?? ""}:${part.id ?? ""}:${index}:${detail.text}`;
    const seen = state?.emittedReasoningKeys;
    if (seen?.has(key)) continue;
    seen?.add(key);
    events.push({ type: "thinking", text: detail.text });
  }
  return events;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function modelFromEvent(event: Record<string, unknown>, fallback: string | undefined): string | undefined {
  const message = isRecord(event.message) ? event.message : {};
  return stringOrUndefined(event.model) ?? stringOrUndefined(message.model) ?? fallback;
}

function textFromEvent(event: Record<string, unknown>): string {
  if (typeof event.text === "string") return event.text;
  if (typeof event.content === "string") return event.content;
  const message = isRecord(event.message) ? event.message : {};
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  const part = isRecord(event.part) ? event.part : {};
  if (typeof part.text === "string") return part.text;
  if (typeof part.content === "string") return part.content;
  return "";
}

function usageFromEvent(event: Record<string, unknown>): TokenUsage | undefined {
  const part = isRecord(event.part) ? event.part : {};
  const usage = isRecord(event.usage) ? event.usage : isRecord(part.usage) ? part.usage : event;
  const tokens = isRecord(event.tokens) ? event.tokens : isRecord(part.tokens) ? part.tokens : {};
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const inputTokens = numberOrUndefined(usage.input_tokens ?? usage.inputTokens ?? tokens.input ?? tokens.input_tokens);
  const outputTokens = numberOrUndefined(
    usage.output_tokens ?? usage.outputTokens ?? tokens.output ?? tokens.output_tokens,
  );
  const cacheReadInputTokens = numberOrUndefined(
    usage.cached_input_tokens ?? usage.cacheReadInputTokens ?? cache.read ?? cache.cache_read,
  );
  const cacheCreationInputTokens = numberOrUndefined(
    usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? cache.write ?? cache.cache_write,
  );
  const reasoningTokens = numberOrUndefined(usage.reasoning_tokens ?? usage.reasoningTokens ?? tokens.reasoning);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadInputTokens === undefined &&
    cacheCreationInputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens };
}

function costFromEvent(event: Record<string, unknown>): number | undefined {
  const part = isRecord(event.part) ? event.part : {};
  return numberOrUndefined(
    event.cost_usd ??
      event.costUsd ??
      event.total_cost_usd ??
      part.cost_usd ??
      part.costUsd ??
      part.total_cost_usd ??
      part.cost,
  );
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorMessage(event: Record<string, unknown>): string | undefined {
  const err = event.error;
  if (err && typeof err === "object" && "message" in err) {
    const message = (err as { message: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  // The CLI nests the human message one level down (`{"error":{"name":…,
  // "data":{"message":…}}}` — e.g. "Model not found" / broker APIError), which
  // otherwise stringifies to "[object Object]".
  if (err && typeof err === "object" && "data" in err) {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === "object" && "message" in data) {
      const message = (data as { message: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
  }
  if (typeof event.message === "string" && event.message.length > 0) return event.message;
  return typeof err === "string" && err.length > 0 ? err : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
