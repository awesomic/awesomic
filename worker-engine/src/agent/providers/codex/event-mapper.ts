import { statSync } from "node:fs";
import { resolve } from "node:path";
import { mimeFromPath } from "../../mime-detect.ts";
import { normalizeWorkspaceEventPath } from "../../workspace.ts";
import type { NormalizedEvent, TokenUsage } from "../normalized-event.ts";

export interface CodexEventMapperOptions {
  cwdPath?: string;
  model?: string;
  /**
   * False when `cwdPath` lives inside a remote runtime (Vercel Sandbox): the
   * worker cannot stat it, so a file_change keeps Codex's own add/update/delete
   * claim and the caller settles it where the files are
   * (`resolveSandboxFileWrites`). Stat'ing here would miss every file and drop
   * every add and update.
   */
  statOnHost?: boolean;
}

/**
 * `codex exec --json` reports every stream retry as a top-level `error` event:
 *
 *     {"type":"error","message":"Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)"}
 *     {"type":"error","message":"Reconnecting... waiting for network"}
 *
 * That is the CLI saying it is still working, not the end of the turn. Reading it
 * as a terminal `session.error` ended the turn, and a terminal event also disarms
 * Studio's no-progress check for the rest of it (`agent/loop.ts` sets
 * `terminalEventProvisional`, after which `resetIdleTimer()` returns early) — so a
 * CLI that reconnected and then went quiet ran until Stop or the 24-hour ceiling.
 *
 * The match is anchored at the CLI's own prefix. Its give-up after the last retry
 * drops that prefix ("stream disconnected before completion: …", followed by
 * `turn.failed`), so that one stays terminal, and any wording the CLI adds later
 * fails closed as an error rather than being swallowed as a notice. Request-layer
 * retries (`request_max_retries`) emit no JSON event at all and need nothing here.
 */
const CODEX_RETRY_NOTICE_PREFIX = "Reconnecting...";

/**
 * Whether one raw `codex exec --json` record is a stream-retry notice. The mapper
 * and the CLI terminal-state tracker (`cli-terminal-state.ts`) must agree on this:
 * if the tracker counted a notice as `failed`, a CLI that retried and then died
 * without its own terminal event would look like a turn that already reported its
 * failure, and the adapters would end it with no error at all.
 */
export function isCodexRetryNotice(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const event = raw as Record<string, unknown>;
  const type = typeof event.type === "string" ? event.type : typeof event.event === "string" ? event.event : "";
  return type === "error" && (eventErrorMessage(event)?.startsWith(CODEX_RETRY_NOTICE_PREFIX) ?? false);
}

/**
 * Codex's answer when the selected model has no room for the request right now
 * (production 2026-10-14..16: 19 chats ended on it, verbatim):
 *
 *     {"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}
 *
 * That is a temporary refusal of a healthy request, so it is named
 * `provider_capacity` and the queue resumes the same thread after a wait
 * (`queue/provider-drop-continuation.ts`). Anchored at the CLI's own opening:
 * any other wording, including a capacity phrase inside a longer error, stays
 * an ordinary fatal error.
 */
const CODEX_MODEL_CAPACITY_RE = /^selected model is at capacity\b/i;

function codexFailureCause(message: string | undefined): { causeCode?: "provider_capacity" } {
  return message !== undefined && CODEX_MODEL_CAPACITY_RE.test(message.trim())
    ? { causeCode: "provider_capacity" }
    : {};
}

export function mapCodexJsonEvent(raw: unknown, options: CodexEventMapperOptions = {}): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const event = raw as Record<string, unknown>;
  const type = String(event.type ?? event.event ?? "");

  if (type === "thread.started" || type === "session.started") {
    return [
      {
        type: "session.started",
        provider: "codex",
        providerSessionId: stringOrNull(event.thread_id ?? event.threadId),
      },
    ];
  }
  if (type === "turn.completed" || type === "session.completed") {
    const usage = usageRecord(event);
    return [
      {
        type: "session.completed",
        model: modelFromEvent(event, usage, options.model),
        costUsd: numberOrUndefined(event.total_cost_usd ?? event.cost_usd ?? event.costUsd ?? usage.total_cost_usd),
        usage: mapUsage(usage),
      },
    ];
  }
  if (type === "turn.failed" || type === "thread.error" || type === "session.error") {
    const usage = usageRecord(event);
    const providerMessage = eventErrorMessage(event);
    return [
      {
        type: "session.error",
        message: providerMessage ?? "Codex turn failed",
        recoverable: false,
        ...(providerMessage ? { providerOrigin: true as const } : {}),
        ...codexFailureCause(providerMessage),
        model: modelFromEvent(event, usage, options.model),
        costUsd: numberOrUndefined(event.total_cost_usd ?? event.cost_usd ?? event.costUsd ?? usage.total_cost_usd),
        usage: mapUsage(usage),
      },
    ];
  }
  if (type === "error") {
    const providerMessage = eventErrorMessage(event);
    if (providerMessage && isCodexRetryNotice(event)) {
      return [
        {
          type: "provider.notice",
          provider: "codex",
          message: providerMessage,
          model: options.model,
        },
      ];
    }
    return [
      {
        type: "session.error",
        message: providerMessage ?? "Codex stream error",
        recoverable: false,
        ...(providerMessage ? { providerOrigin: true as const } : {}),
        ...codexFailureCause(providerMessage),
      },
    ];
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    return mapCodexItem(event.item, type, options);
  }

  // CLI fallback / older JSONL shapes retained for robustness.
  if (type === "message") {
    return [
      {
        type: "message",
        role: "assistant",
        text: String(event.text ?? event.content ?? ""),
        model: modelFromEvent(event, usageRecord(event), options.model),
      },
    ];
  }
  if (type === "tool_result" || type === "item.tool_result") {
    return [
      mapToolResult(
        String(event.toolUseId ?? event.tool_use_id ?? event.id ?? ""),
        event.output ?? event.result ?? null,
        Boolean(event.isError ?? event.is_error),
      ),
    ];
  }
  if (event.tool_call || event.toolName || event.tool_name) {
    // A tool event without a stable id could never be paired with its result.
    const toolUseId = stringOrUndefined(event.toolUseId ?? event.tool_use_id ?? event.id);
    if (!toolUseId) return [];
    return [
      {
        type: "tool_use",
        toolName: String(event.toolName ?? event.tool_name ?? "tool"),
        toolUseId,
        input: event.input ?? event.arguments ?? {},
      },
    ];
  }
  return [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function modelFromEvent(
  event: Record<string, unknown>,
  usage: Record<string, unknown>,
  fallback: string | undefined,
): string | undefined {
  const response =
    event.response && typeof event.response === "object" ? (event.response as Record<string, unknown>) : {};
  return (
    stringOrUndefined(event.model) ??
    stringOrUndefined(event.model_name) ??
    stringOrUndefined(response.model) ??
    stringOrUndefined(usage.model) ??
    fallback
  );
}

function usageRecord(event: Record<string, unknown>): Record<string, unknown> {
  return event.usage && typeof event.usage === "object" ? (event.usage as Record<string, unknown>) : {};
}

function mapCodexItem(raw: unknown, eventType: string, options: CodexEventMapperOptions): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const item = raw as Record<string, unknown>;
  const itemType = String(item.type ?? "");
  const completed = eventType === "item.completed";

  if (itemType === "agent_message" && completed) {
    return [{ type: "message", role: "assistant", text: String(item.text ?? ""), model: options.model }];
  }
  if (itemType === "reasoning" && completed) {
    return [{ type: "thinking", text: String(item.text ?? "") }];
  }
  // Tool items pair tool_use (item.started) with tool_result (item.completed) by the
  // item's own id; a tool item without one can't be paired, so it is skipped.
  const id = stringOrUndefined(item.id);
  if (itemType === "command_execution" && id) {
    if (!completed)
      return [{ type: "tool_use", toolName: "command_execution", toolUseId: id, input: { command: item.command } }];
    const isError = isTerminalToolErrorStatus(item.status);
    return [mapToolResult(id, commandExecutionOutput(item, isError), isError)];
  }
  if (itemType === "mcp_tool_call" && id) {
    const toolName = `mcp__${String(item.server ?? "server")}__${String(item.tool ?? "tool")}`;
    if (!completed) return [{ type: "tool_use", toolName, toolUseId: id, input: item.arguments ?? {} }];
    return [
      mapToolResult(
        id,
        item.result ?? item.error ?? null,
        isTerminalToolErrorStatus(item.status) || Boolean(item.error),
      ),
    ];
  }
  if (itemType === "web_search" && id) {
    if (!completed) return [{ type: "tool_use", toolName: "web_search", toolUseId: id, input: { query: item.query } }];
    return [mapToolResult(id, { query: item.query }, false)];
  }
  if (itemType === "file_change" && completed) {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    return changes.flatMap((change) => {
      if (!change || typeof change !== "object") return [];
      const path = (change as { path?: unknown }).path;
      if (typeof path !== "string" || path.length === 0) return [];
      const normalizedPath = options.cwdPath ? normalizeWorkspaceEventPath(options.cwdPath, path) : path;
      if (!normalizedPath) return [];
      const fileState = resolveFileChangeState(
        options.statOnHost === false ? undefined : options.cwdPath,
        normalizedPath,
        (change as { kind?: unknown }).kind,
      );
      if (!fileState) return [];
      return [
        {
          type: "file_write" as const,
          path: normalizedPath,
          size: fileState.size,
          mimeType: mimeFromPath(normalizedPath),
          deletedAt: fileState.deletedAt,
        },
      ];
    });
  }
  if (itemType === "error" && completed) {
    return [
      {
        type: "provider.notice",
        provider: "codex",
        message: String(item.message ?? "Codex item error"),
        model: options.model,
      },
    ];
  }
  return [];
}

function resolveFileChangeState(
  cwdPath: string | undefined,
  normalizedPath: string,
  rawKind: unknown,
): { size: number; deletedAt: string | null } | null {
  const kind = typeof rawKind === "string" ? rawKind.toLowerCase() : "";
  if (!cwdPath) {
    return { size: 0, deletedAt: isDeleteKind(kind) ? new Date().toISOString() : null };
  }

  try {
    const stat = statSync(resolve(cwdPath, normalizedPath));
    if (!stat.isFile()) return null;
    return { size: stat.size, deletedAt: null };
  } catch (err: unknown) {
    if (isDeleteKind(kind)) return { size: 0, deletedAt: new Date().toISOString() };
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") return null;
    return null;
  }
}

function isDeleteKind(kind: string): boolean {
  return kind === "delete" || kind === "remove" || kind === "unlink";
}

function mapToolResult(toolUseId: string, output: unknown, isError: boolean): NormalizedEvent {
  return { type: "tool_result", toolUseId, output, isError };
}

/**
 * A failed shell command's reason lives in `exit_code` and `status`, not in its
 * output. Codex 0.160.0, measured with `codex exec --json`:
 *
 *     {"type":"item.completed","item":{"id":"item_1","type":"command_execution",
 *      "command":"/bin/bash -lc 'rg -q zzz_nomatch /etc/hostname'",
 *      "aggregated_output":"","exit_code":1,"status":"failed"}}
 *
 * Keeping only `aggregated_output` saved that as a failure with an empty result,
 * so neither the person nor a later reader of the transcript could tell why it
 * failed (production 2026-10-26..30: quiet `rg` misses and an `exec`'d server).
 * A failed command therefore leads with the same `Exit code N` line Claude Code
 * puts on a failed Bash result, followed by whatever it printed; a failure with
 * no exit code names its status instead. Success output is kept as reported.
 */
function commandExecutionOutput(item: Record<string, unknown>, isError: boolean): string {
  const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
  if (!isError) return output;
  const reason = Number.isInteger(item.exit_code)
    ? `Exit code ${item.exit_code}`
    : `Command ${String(item.status).trim().toLowerCase()} without an exit code`;
  return output.length > 0 ? `${reason}\n${output}` : reason;
}

function isTerminalToolErrorStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  return ["failed", "cancelled", "canceled", "timed_out", "timeout", "expired"].includes(status.trim().toLowerCase());
}

function mapUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  // OpenAI/Codex (Responses API) usage semantics — verified against prod gpt-5.5
  // records 2026-06-13; DO NOT "simplify" without re-verifying, both are subtle:
  //   * `input_tokens` is the TOTAL input; `cached_input_tokens` and (Codex
  //     0.153.4+) `cache_write_input_tokens` are SUBSETS of it. Uncached =
  //     total − cache read − cache write, each class billed at its own rate
  //     (cost-aggregator openai branch). Write ⊆ total was observed live on
  //     2026-09-06: gpt-6-astra reported input 11,039 / write 11,036 / read 0.
  //     Aggregate proof: prod uncached 118.8M + cached 1.07B = 1.19B total at a
  //     ~90% hit ratio — only coherent if cached ⊆ input_tokens. Removing this
  //     subtraction would double-bill the cached prefix at the full rate.
  //   * `output_tokens` ALREADY INCLUDES `reasoning_output_tokens` (a subset), so
  //     reasoning is billed via output_tokens. `reasoningTokens` below is captured
  //     for observability ONLY — adding it to cost would double-charge reasoning.
  const totalInputTokens = numberOrUndefined(usage.input_tokens);
  const cachedInputTokens = numberOrUndefined(usage.cached_input_tokens);
  const cacheWriteInputTokens = numberOrUndefined(usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens);
  return {
    inputTokens:
      totalInputTokens === undefined
        ? undefined
        : Math.max(totalInputTokens - (cachedInputTokens ?? 0) - (cacheWriteInputTokens ?? 0), 0),
    outputTokens: numberOrUndefined(usage.output_tokens),
    cacheCreationInputTokens: cacheWriteInputTokens,
    cacheReadInputTokens: numberOrUndefined(usage.cached_input_tokens),
    reasoningTokens: numberOrUndefined(usage.reasoning_output_tokens ?? usage.reasoning_tokens),
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function eventErrorMessage(event: Record<string, unknown>): string | undefined {
  const err = event.error;
  if (err && typeof err === "object" && "message" in err) {
    const message = (err as { message: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  if (typeof event.message === "string" && event.message.length > 0) return event.message;
  return typeof err === "string" && err.length > 0 ? err : undefined;
}
