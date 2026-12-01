import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKRateLimitEvent,
  SDKResultMessage,
  SDKSystemMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKToolUseSummaryMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { classifyClaudeAssistantError } from "@/agent/provider-auth/failure-classifier.ts";
import {
  AGENT_MESSAGE_DELTA_EVENT,
  PROVIDER_INIT_SUMMARY_FIELD_NAMES,
  type ProviderInitSummary,
} from "@/shared/types/events.ts";
import {
  contextObservedEvent,
  type NormalizedEvent,
  PROVIDER_USAGE_WINDOWS_EVENT,
  requestPromptTokens,
  type TokenUsage,
} from "../normalized-event.ts";
import { subagentFailureMessage } from "./subagent-failure-cause.ts";
import { parseClaudeUsageWindows } from "./usage-windows.ts";

/**
 * Model id Claude Code stamps on a message it fabricates locally (an API-error or
 * interruption notice). No inference ran, so it never names the turn's model: a
 * usage row recorded under it is priced at the unknown-model fallback tier.
 */
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

function inferenceModel(value: unknown): string | undefined {
  return typeof value === "string" && value !== CLAUDE_SYNTHETIC_MODEL ? value : undefined;
}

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

interface SystemSubtypeMessage {
  type: "system";
  subtype: string;
}

interface SDKModelRefusalFallbackMessage extends SystemSubtypeMessage {
  subtype: "model_refusal_fallback";
  trigger?: string;
  direction?: string;
  original_model?: string;
  fallback_model?: string;
  api_refusal_category?: string;
  api_refusal_explanation?: string;
}

export interface ClaudeEventMapState {
  activeMessageIds: Map<string, string>;
  /** `task_type` from each `task_started`, by `task_id`: the matching
   * `task_notification` does not repeat it, and it alone says whether a
   * subagent or the agent's own background command ended. */
  taskTypes: Map<string, string>;
  /** Whether this process's `system/init` has arrived: background work reported before it is an earlier process's. */
  initSeen: boolean;
}

export function createClaudeEventMapState(): ClaudeEventMapState {
  return { activeMessageIds: new Map(), taskTypes: new Map(), initSeen: false };
}

/**
 * Claude Code's usage report for the subscription's 5-hour and weekly windows,
 * exactly as this event reported them. A window it did not name is null here;
 * the saved snapshot (`claude-usage-snapshot.ts`) is the one place that keeps it.
 */
function observeUsageWindows(msg: SDKRateLimitEvent): NormalizedEvent[] {
  const reported = parseClaudeUsageWindows(msg.rate_limit_info);
  if (!reported.primary && !reported.secondary) return [];
  return [
    {
      type: PROVIDER_USAGE_WINDOWS_EVENT,
      windows: { primary: reported.primary ?? null, secondary: reported.secondary ?? null },
    },
  ];
}

/**
 * Claude Code task types that are the agent's own background command or tool
 * call, not a subagent: a background or long-running Bash (`local_bash`, ids
 * `b…`), a Monitor watcher (`monitor_mcp`, `monitor_ws`), a backgrounded MCP
 * call (`mcp_task`). Their exit status is the command's result, which the CLI
 * hands back to the agent itself, so a non-zero exit is not a failed subagent.
 *
 * Named members only: a task type outside this set (a subagent, a workflow, a
 * teammate, or one a future CLI adds) keeps reporting a failure, so a new type
 * shows up as a visible false alarm rather than a silently hidden failure.
 */
const NON_SUBAGENT_TASK_TYPES: ReadonlySet<string> = new Set(["local_bash", "monitor_mcp", "monitor_ws", "mcp_task"]);

/**
 * Whether a notification is Claude Code's report of background work an earlier
 * CLI process started and never finished. A resumed run (`--resume`) reports
 * such work before its own `system/init` (CLI 2.1.293: one lost task's summary
 * reads `… didn't finish before the previous session ended`, status `stopped`,
 * or `failed` when its output file is gone, with no `task_type`; the SDK's
 * `reason: 'worker_restart'` names the same case), and nothing this process
 * starts can end before its `init`. The signal is that position, not the
 * wording; a report that ever arrives after `init` falls back to an ordinary
 * failure row.
 */
function isLostWithEarlierRun(
  msg: SDKTaskNotificationMessage,
  taskType: string | undefined,
  state: ClaudeEventMapState,
): boolean {
  if (state.initSeen || taskType !== undefined) return false;
  return msg.status === "stopped" || msg.status === "failed";
}

function streamKey(parentToolUseId: string | null): string {
  return parentToolUseId ?? "root";
}

function stringNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value) => {
    if (typeof value !== "string") return [];
    const name = value.trim();
    return name ? [name] : [];
  });
}

function mcpServerNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const name = (value as Record<string, unknown>).name;
    if (typeof name !== "string") return [];
    const trimmed = name.trim();
    return trimmed ? [trimmed] : [];
  });
}

function summarizeClaudeInit(msg: SDKSystemMessage): ProviderInitSummary {
  const raw = msg as unknown as Record<string, unknown>;
  const model = typeof raw.model === "string" ? raw.model : undefined;
  const claudeCodeVersion = typeof raw.claude_code_version === "string" ? raw.claude_code_version : undefined;
  const toolNames = stringNames(raw.tools);
  const serverNames = mcpServerNames(raw.mcp_servers);
  return {
    provider: "claude",
    ...(model ? { model } : {}),
    ...(claudeCodeVersion ? { [PROVIDER_INIT_SUMMARY_FIELD_NAMES.claudeCodeVersion]: claudeCodeVersion } : {}),
    [PROVIDER_INIT_SUMMARY_FIELD_NAMES.toolCount]: toolNames.length,
    [PROVIDER_INIT_SUMMARY_FIELD_NAMES.toolNames]: toolNames,
    [PROVIDER_INIT_SUMMARY_FIELD_NAMES.mcpServerCount]: serverNames.length,
    [PROVIDER_INIT_SUMMARY_FIELD_NAMES.mcpServerNames]: serverNames,
  };
}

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
    } else if (
      // `server_tool_use`/`mcp_tool_use` close in the assistant message itself with a
      // typed result block (`web_search_tool_result`, `mcp_tool_result`, …). Mapping
      // them to `tool_result` keeps every tool_use id paired, which the turn's idle
      // timer relies on.
      typeof t === "string" &&
      (t === "tool_result" || t.endsWith("_tool_result")) &&
      typeof block.tool_use_id === "string"
    ) {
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

function stringifyToolResultContent(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return null;
  try {
    JSON.stringify(content);
    return content;
  } catch {
    return String(content);
  }
}

function mapAssistantMessage(msg: SDKAssistantMessage): NormalizedEvent[] {
  const subagentId = msg.parent_tool_use_id ?? undefined;
  const events: NormalizedEvent[] = [];
  // Per-inference usage — each assistant message bills separately. loop.ts SUMS
  // these so a multi-inference turn is costed correctly; the final `result`
  // usage alone undercounts a long turn (prod 2026-05-27).
  const inferenceUsage = mapUsage(msg.message?.usage);
  const model = inferenceModel(msg.message?.model);
  const messageId = typeof msg.message?.id === "string" ? msg.message.id : undefined;
  if (inferenceUsage) {
    events.push({ type: "usage.delta", usage: inferenceUsage, model });
    // One assistant message is one request, so its usage is that request's
    // whole prompt. A Task-tool subagent runs in its own window: its prompt
    // bills but says nothing about the parent's context.
    if (!subagentId) events.push(...contextObservedEvent(requestPromptTokens(inferenceUsage)));
  }
  // Claude Code sets `error` only on the message it fabricates for a failed API
  // call. Its text is that failure's notice, not something the model said, so on
  // the root agent it becomes the turn's error instead of an agent reply. A
  // subagent's notice stays in that subagent's transcript: the parent can still
  // recover, and its own outcome then replaces this error.
  const errorNotice: string[] = [];
  for (const block of recognizedBlocks(msg.message?.content)) {
    if (block.type === "text" && block.text.trim().length > 0) {
      if (msg.error && !subagentId) {
        errorNotice.push(block.text.trim());
      } else {
        events.push({
          type: "message",
          role: "assistant",
          text: block.text,
          messageId,
          subagentId,
          model,
        });
      }
    } else if (block.type === "thinking" && block.thinking.trim().length > 0) {
      events.push({ type: "thinking", text: block.thinking, subagentId });
    } else if (block.type === "tool_use" || block.type === "mcp_tool_use" || block.type === "server_tool_use") {
      events.push({ type: "tool_use", toolName: block.name, toolUseId: block.id, input: block.input, subagentId });
    } else if (block.type === "tool_result") {
      events.push({
        type: "tool_result",
        toolUseId: block.tool_use_id,
        output: stringifyToolResultContent(block.content),
        isError: Boolean(block.is_error),
        subagentId,
      });
    }
  }

  if (msg.error) {
    const providerAuthErrorCode = classifyClaudeAssistantError(msg.error);
    events.push({
      type: "session.error",
      message: errorNotice.join("\n\n") || msg.error,
      recoverable: msg.error === "rate_limit" || msg.error === "server_error",
      providerOrigin: true,
      // The notice's prose ("You've hit your session limit") may not name the
      // failure, or may be reworded; Claude Code's own error kind does name it.
      ...(providerAuthErrorCode ? { providerAuthErrorCode } : {}),
    });
  }

  return events;
}

function mapPartialAssistantMessage(msg: SDKPartialAssistantMessage, state: ClaudeEventMapState): NormalizedEvent[] {
  const event = msg.event as unknown as Record<string, unknown>;
  const key = streamKey(msg.parent_tool_use_id);
  if (event.type === "message_start") {
    state.activeMessageIds.delete(key);
    const message = event.message;
    if (!message || typeof message !== "object") return [];
    const messageId = (message as Record<string, unknown>).id;
    if (typeof messageId === "string" && messageId.length > 0) {
      state.activeMessageIds.set(key, messageId);
    }
    return [];
  }
  if (event.type === "message_stop") {
    state.activeMessageIds.delete(key);
    return [];
  }
  if (event.type !== "content_block_delta") return [];
  const delta = event.delta;
  if (!delta || typeof delta !== "object") return [];
  const rawDelta = delta as Record<string, unknown>;
  if (rawDelta.type !== "text_delta" || typeof rawDelta.text !== "string" || rawDelta.text.length === 0) return [];
  const messageId = state.activeMessageIds.get(key);
  if (!messageId) return [];
  return [
    {
      type: AGENT_MESSAGE_DELTA_EVENT,
      messageId,
      textDelta: rawDelta.text,
      subagentId: msg.parent_tool_use_id ?? undefined,
    },
  ];
}

function mapUserMessage(msg: SDKUserMessage): NormalizedEvent[] {
  const subagentId = msg.parent_tool_use_id ?? undefined;
  const content = msg.message?.content;
  if (typeof content === "string") return [];
  const events: NormalizedEvent[] = [];
  for (const block of recognizedBlocks(content)) {
    if (block.type === "tool_result") {
      events.push({
        type: "tool_result",
        toolUseId: block.tool_use_id,
        output: stringifyToolResultContent(block.content),
        isError: Boolean(block.is_error),
        subagentId,
      });
    }
  }
  return events;
}

function mapSystemMessage(msg: SDKSystemMessage): NormalizedEvent[] {
  const subtype = (msg as SystemSubtypeMessage).subtype;
  switch (subtype) {
    case "init":
      return [
        {
          type: "session.started",
          provider: "claude",
          providerSessionId: msg.session_id,
          model: typeof msg.model === "string" ? msg.model : undefined,
          providerInit: summarizeClaudeInit(msg),
        },
      ];
    case "api_retry":
    case "compact_boundary":
      return [{ type: "progress" }];
    default:
      return [];
  }
}

type ModelFallbackDirection = "retry" | "revert" | "sticky";

const MODEL_FALLBACK_DIRECTIONS: ReadonlySet<ModelFallbackDirection> = new Set(["retry", "revert", "sticky"]);
const DEFAULT_MODEL_FALLBACK_DIRECTION = "retry" as const;

function isModelFallbackDirection(value: unknown): value is ModelFallbackDirection {
  return typeof value === "string" && MODEL_FALLBACK_DIRECTIONS.has(value as ModelFallbackDirection);
}

function mapModelFallback(msg: SDKModelRefusalFallbackMessage): NormalizedEvent[] {
  const originalModel = typeof msg.original_model === "string" ? msg.original_model : "";
  const fallbackModel = typeof msg.fallback_model === "string" ? msg.fallback_model : "";
  // Without both endpoints the notice is meaningless — drop it rather than
  // render "undefined → undefined".
  if (!originalModel || !fallbackModel) return [];
  const direction = isModelFallbackDirection(msg.direction) ? msg.direction : DEFAULT_MODEL_FALLBACK_DIRECTION;
  return [
    {
      type: "model_fallback",
      trigger: typeof msg.trigger === "string" ? msg.trigger : "refusal",
      direction,
      originalModel,
      fallbackModel,
      category: typeof msg.api_refusal_category === "string" ? msg.api_refusal_category : null,
      explanation: typeof msg.api_refusal_explanation === "string" ? msg.api_refusal_explanation : null,
    },
  ];
}

function mapToolUseSummary(msg: SDKToolUseSummaryMessage): NormalizedEvent[] {
  const summary = typeof msg.summary === "string" ? msg.summary.trim() : "";
  if (!summary) return [];
  const precedingToolUseIds = Array.isArray(msg.preceding_tool_use_ids)
    ? msg.preceding_tool_use_ids.filter((id): id is string => typeof id === "string")
    : [];
  return [{ type: "tool_summary", summary, precedingToolUseIds }];
}

function mapResultMessage(msg: SDKResultMessage): NormalizedEvent[] {
  const model = inferenceModel((msg as { model?: unknown }).model);
  const inclusive = mapModelUsage((msg as { modelUsage?: unknown }).modelUsage);
  const costUsd = inclusive?.costUsd ?? (typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined);
  const usage = inclusive?.usage ?? mapUsage((msg as { usage?: unknown }).usage);
  if (msg.subtype === "success") {
    if (msg.is_error) {
      const providerMessage = typeof msg.result === "string" && msg.result.length > 0 ? msg.result : undefined;
      return [
        {
          type: "session.error",
          message: providerMessage ?? "Claude turn failed",
          recoverable: true,
          ...(providerMessage ? { providerOrigin: true as const } : {}),
          model: typeof model === "string" ? model : undefined,
          costUsd,
          usage,
        },
      ];
    }
    return [
      {
        type: "session.completed",
        model: typeof model === "string" ? model : undefined,
        costUsd,
        usage,
      },
    ];
  }
  if (msg.subtype === "error_max_budget_usd") {
    return [
      {
        type: "session.budget_exceeded",
        model: typeof model === "string" ? model : undefined,
        costUsd,
        usage,
      },
    ];
  }
  const resultMessage = (msg as unknown as { message?: unknown }).message;
  const providerMessage =
    firstClaudeResultError(msg) ?? (typeof resultMessage === "string" ? resultMessage || undefined : undefined);
  return [
    {
      type: "session.error",
      message: providerMessage ?? msg.subtype,
      recoverable: msg.subtype !== "error_during_execution",
      ...(providerMessage ? { providerOrigin: true as const } : {}),
      model: typeof model === "string" ? model : undefined,
      costUsd,
      usage,
    },
  ];
}

/**
 * Claude SDK execution failures place their useful reason in `errors[]`, not
 * `message`. Keep only the first non-empty string unchanged; arbitrary
 * objects/JSON remain ignored.
 */
function firstClaudeResultError(msg: SDKResultMessage): string | null {
  const errors = (msg as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  for (const value of errors) {
    if (typeof value !== "string") continue;
    if (value.trim().length > 0) return value;
  }
  return null;
}

function mapModelUsage(raw: unknown): { usage: TokenUsage; costUsd?: number } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  let costUsd = 0;
  let completeCost = true;
  let accepted = 0;

  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const inputTokens = nonNegativeNumber(entry.inputTokens);
    const outputTokens = nonNegativeNumber(entry.outputTokens);
    const cacheCreationInputTokens = nonNegativeNumber(entry.cacheCreationInputTokens);
    const cacheReadInputTokens = nonNegativeNumber(entry.cacheReadInputTokens);
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cacheCreationInputTokens === undefined &&
      cacheReadInputTokens === undefined
    ) {
      continue;
    }
    accepted++;
    totals.inputTokens += inputTokens ?? 0;
    totals.outputTokens += outputTokens ?? 0;
    totals.cacheCreationInputTokens += cacheCreationInputTokens ?? 0;
    totals.cacheReadInputTokens += cacheReadInputTokens ?? 0;
    const entryCost = nonNegativeNumber(entry.costUSD);
    if (entryCost === undefined) completeCost = false;
    else costUsd += entryCost;
  }

  if (accepted === 0) return undefined;
  return { usage: totals, ...(completeCost ? { costUsd } : {}) };
}

function mapUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  return {
    inputTokens: numberOrUndefined(usage.input_tokens),
    outputTokens: numberOrUndefined(usage.output_tokens),
    cacheCreationInputTokens: numberOrUndefined(usage.cache_creation_input_tokens),
    cacheReadInputTokens: numberOrUndefined(usage.cache_read_input_tokens),
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function mapTaskStarted(msg: SDKTaskStartedMessage, state: ClaudeEventMapState): NormalizedEvent[] {
  if (msg.task_type) state.taskTypes.set(msg.task_id, msg.task_type);
  return [
    {
      type: "subagent.started",
      agentName: msg.description || msg.workflow_name || msg.task_type || "task",
      agentType: msg.subagent_type,
      subagentId: msg.task_id,
    },
  ];
}

function mapTaskNotification(msg: SDKTaskNotificationMessage, state: ClaudeEventMapState): NormalizedEvent[] {
  // The child's own messages carry `parent_tool_use_id`, not `task_id`, so the
  // spawning call's id is what lets the loop release the child's tool calls.
  const toolUseId = msg.tool_use_id ? { toolUseId: msg.tool_use_id } : {};
  const taskType = state.taskTypes.get(msg.task_id);
  state.taskTypes.delete(msg.task_id);
  // Not a subagent failure, but the started row still has to close: an
  // ordinary `stopped` (no `reason`) is a task the agent ended itself
  // (TaskStop) or the CLI ended with its own process, and a background
  // command's `failed` is just its exit status. A stop that carries a `reason`
  // (the SDK's `worker_restart`: the task was found orphaned, its work lost)
  // and any other status keep reporting, so an unknown one stays visible. Both
  // closes need this process's `task_started`: an unregistered task (a lost
  // record, another process) stays visible however it ended. Work lost with
  // an earlier process is marked so the loop, which knows whether that process
  // belonged to this turn, can tell it from a new failure.
  const lostWithEarlierRun = isLostWithEarlierRun(msg, taskType, state);
  const reason = msg.reason;
  const ordinaryStop = msg.status === "stopped" && reason === undefined && taskType !== undefined;
  const commandFailed = msg.status === "failed" && taskType !== undefined && NON_SUBAGENT_TASK_TYPES.has(taskType);
  if (msg.status === "completed") {
    return [
      {
        type: "subagent.completed",
        agentName: "",
        subagentId: msg.task_id,
        ...toolUseId,
        toolUses: msg.usage?.tool_uses,
      },
    ];
  }
  if (ordinaryStop || commandFailed) {
    // No tool-use count: the loop reads `toolUses === 0` as "finished without
    // doing anything", which a stop the agent or user asked for is not.
    return [{ type: "subagent.completed", agentName: "", subagentId: msg.task_id, ...toolUseId }];
  }
  // A stop with a reason keeps it beside the CLI's summary, which is usually
  // just the task's description and would otherwise hide why it ended. The
  // reason is prefixed once: `stopped (worker_restart): <summary>`, or just
  // `stopped (worker_restart)` when the summary is empty.
  const stopCause = msg.status === "stopped" && reason !== undefined ? `stopped (${String(reason)})` : undefined;
  const summary = typeof msg.summary === "string" ? msg.summary.trim() : "";
  return [
    {
      type: "subagent.errored",
      agentName: "",
      subagentId: msg.task_id,
      ...toolUseId,
      message: stopCause
        ? subagentFailureMessage(msg.status, summary ? `${stopCause}: ${summary}` : stopCause)
        : subagentFailureMessage(msg.status, msg.summary),
      ...(lostWithEarlierRun ? { lostWithEarlierRun: true as const } : {}),
    },
  ];
}

export function mapClaudeMessage(
  msg: SDKMessage,
  state: ClaudeEventMapState = createClaudeEventMapState(),
): NormalizedEvent[] {
  switch (msg.type) {
    case "stream_event":
      return mapPartialAssistantMessage(msg, state);
    case "assistant":
      return mapAssistantMessage(msg);
    case "user":
      return mapUserMessage(msg);
    case "system":
      if ("subtype" in msg) {
        switch ((msg as SystemSubtypeMessage).subtype) {
          case "init":
            state.initSeen = true;
            return mapSystemMessage(msg as SDKSystemMessage);
          case "api_retry":
          case "compact_boundary":
            return mapSystemMessage(msg as SDKSystemMessage);
          case "task_started":
            return mapTaskStarted(msg as unknown as SDKTaskStartedMessage, state);
          case "task_notification":
            return mapTaskNotification(msg as unknown as SDKTaskNotificationMessage, state);
          case "model_refusal_fallback":
            return mapModelFallback(msg as unknown as SDKModelRefusalFallbackMessage);
          default:
            return [];
        }
      }
      return [];
    case "tool_use_summary":
      return mapToolUseSummary(msg);
    case "result":
      return mapResultMessage(msg);
    case "rate_limit_event":
      return observeUsageWindows(msg);
    default:
      return [];
  }
}
