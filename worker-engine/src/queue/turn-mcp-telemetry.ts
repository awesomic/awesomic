/**
 * The one owner of the `mcp_usage_events` writes a single agent turn produces.
 *
 * A turn emits two different records, at two different moments:
 *
 * - once, before the provider runs, the bindings the turn resolved
 *   (`resolved_for_turn`) — this is the attribution every later row is matched
 *   against;
 * - then, as the turn streams, the outcome of each installed-connector tool
 *   call (`tool_call`) — the rows the admin failure predicates actually read.
 *
 * Both are side-channel observability: neither may fail a turn. The resolved
 * write is wrapped fail-open here; `recordMcpToolCallUsage` already owns its
 * own fail-open boundary.
 *
 * This module exists so the turn worker reaches connector telemetry through a
 * focused owner instead of carrying the accumulator, the flush condition and
 * the two write call sites inline.
 */

import type { ResolvedRuntimeMcpBinding } from "@/agent/mcp-bindings.ts";
import { type McpToolCallUsage, recordMcpToolCallUsage, recordResolvedMcpUsage } from "@/agent/mcp-bindings.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ExtractedConnectorCall } from "@/monitoring/mcp-connector-call-extractor.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("turn-mcp-telemetry");

/** Identity every `mcp_usage_events` row written for a turn is attributed to. */
export interface TurnMcpTelemetryScope {
  taskId: string;
  sessionId: string;
  messageId: string;
  provider: string;
}

/**
 * Writes the turn's `resolved_for_turn` attachment records. Fail-open: a
 * telemetry write must never take down a turn that is otherwise fine.
 */
export async function recordResolvedMcpBindingsForTurn(
  pool: PgPool,
  input: TurnMcpTelemetryScope & { bindings: readonly ResolvedRuntimeMcpBinding[] },
): Promise<void> {
  try {
    await recordResolvedMcpUsage(pool, input);
  } catch (err) {
    log.warn("failed to record MCP usage", {
      session_id: input.sessionId,
      task_id: input.taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Collects the installed-connector calls of one turn and writes them once it settles. */
export interface TurnConnectorCallSink {
  /** Records one settled connector call observed in the turn's event stream. */
  observe(call: ExtractedConnectorCall): void;
  /** Writes what was observed. A turn that called no connector writes nothing. */
  flush(scope: TurnMcpTelemetryScope): Promise<void>;
}

/**
 * @param pool absent on turn paths with no database (focused tests, and the
 *   worker before a pool is configured). The sink then collects nothing and
 *   flushing is a no-op, so callers need no null handling of their own.
 */
export function createTurnConnectorCallSink(pool: PgPool | undefined): TurnConnectorCallSink {
  const calls: McpToolCallUsage[] = [];
  return {
    observe(call) {
      if (!pool) return;
      calls.push(call);
    },
    async flush(scope) {
      if (!pool || calls.length === 0) return;
      await recordMcpToolCallUsage(pool, { ...scope, calls });
      calls.length = 0;
    },
  };
}
