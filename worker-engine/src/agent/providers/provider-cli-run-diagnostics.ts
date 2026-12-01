/**
 * Universal CLI run diagnostics for claude / codex / opencode / cursor.
 *
 * Every provider CLI termination finalizes exactly one structured, redacted
 * record — including empty stderr (stderr_bytes: 0). The record goes to the
 * structured log always; adapters may also forward it via ProviderRunOpts
 * onCliDiagnostic for durable session storage. User-facing chat errors stay
 * short; this object is operator/debug only.
 */

import { createLogger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { ProviderObservedError } from "./normalized-event.ts";
import { redactSandboxCliDiagnostics } from "./sandbox-cli-diagnostics.ts";

export const CLI_RUN_DIAGNOSTICS_PROVIDER_OPTION = "cli_run_diagnostics";

export type ProviderCliRunRuntime = "sandbox" | "host" | "sidecar";
export type ProviderCliRunOutcome = "success" | "fail" | "abort" | "incomplete_completion";
export type ProviderCliAbortReason = "abort_signal" | "provider_interrupt" | null;

/** Shared shape emitted by every provider CLI run. Cursor may attach extras. */
export interface ProviderCliRunDiagnostic {
  provider: AgentProviderId;
  runtime: ProviderCliRunRuntime;
  model: string;
  elapsed_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
  exit_code: number | null;
  abort_reason: ProviderCliAbortReason;
  outcome: ProviderCliRunOutcome;
  /** Compact terminal label, e.g. process_exit | incomplete | aborted. */
  terminal_event: string | null;
  /** Bounded redacted categories / stderr tail — never credentials. */
  diagnostics: string;
  sandbox_name?: string | null;
  cmd_id?: string | null;
  /** Extra closed-allowlist fields (Cursor stream/debug summaries, etc.). */
  [key: string]: unknown;
}

export interface ProviderCliRunDiagnosticCompactSummary {
  provider: AgentProviderId;
  runtime: ProviderCliRunRuntime;
  exit_code: number | null;
  stderr_bytes: number;
  outcome: ProviderCliRunOutcome;
  terminal_event: string | null;
}

const log = createLogger("provider-cli-run-diagnostics");

type ProviderCliRunDiagnosticLogger = (entry: ProviderCliRunDiagnostic) => void;

let providerCliRunDiagnosticLogger: ProviderCliRunDiagnosticLogger = (entry) => {
  log.warn("provider-cli-run-diagnostic", { ...entry });
};

export function setProviderCliRunDiagnosticLoggerForTest(logger: ProviderCliRunDiagnosticLogger | null): void {
  providerCliRunDiagnosticLogger = logger ?? ((entry) => log.warn("provider-cli-run-diagnostic", { ...entry }));
}

export function emitProviderCliRunDiagnostic(entry: ProviderCliRunDiagnostic): void {
  providerCliRunDiagnosticLogger(entry);
}

export function compactCliRunDiagnosticSummary(
  entry: ProviderCliRunDiagnostic,
): ProviderCliRunDiagnosticCompactSummary {
  return {
    provider: entry.provider,
    runtime: entry.runtime,
    exit_code: entry.exit_code,
    stderr_bytes: entry.stderr_bytes,
    outcome: entry.outcome,
    terminal_event: entry.terminal_event,
  };
}

/**
 * Compact exit Error for chat/done_err surfaces. Metadata only — never appends
 * diagnostics/stderr text (full redacted record stays on the structured log and
 * session.provider_options.cli_run_diagnostics).
 */
export function formatProviderCliExitError(label: string, entry: ProviderCliRunDiagnostic): string {
  const exit = entry.exit_code === null ? "null" : String(entry.exit_code);
  const terminal = entry.terminal_event ?? "none";
  return `${label} exited ${exit} (outcome=${entry.outcome} stderr_bytes=${entry.stderr_bytes} terminal_event=${terminal})`;
}

/**
 * What every adapter throws when its CLI process ends the turn without a
 * result, carrying `formatProviderCliExitError`'s message.
 *
 * The type is the contract: `queue/agent-turn-failure-cause.ts` classifies it
 * as `provider_process_exit` by class, never by the prose above, so rewording
 * the message cannot silently drop the cause again. It extends
 * `ProviderObservedError` because the exit is a fact the adapter saw itself;
 * that also keeps Cursor's provider-observed promotion in
 * `agent/turn-settlement.ts` working for the exit it used to throw untyped.
 */
export class ProviderCliExitError extends ProviderObservedError {
  override readonly name = "ProviderCliExitError";

  constructor(label: string, entry: ProviderCliRunDiagnostic) {
    super(formatProviderCliExitError(label, entry));
  }
}

export interface ProviderCliRunCollectorInit {
  provider: AgentProviderId;
  runtime: ProviderCliRunRuntime;
  model: string;
  startedAt?: number;
  sandboxName?: string | null;
}

export interface ProviderCliRunFinalizeInput {
  exit_code: number | null;
  abort_reason?: ProviderCliAbortReason;
  outcome: ProviderCliRunOutcome;
  terminal_event: string | null;
  diagnostics?: string;
  cmd_id?: string | null;
  /** Merged into the emitted record (Cursor stream/debug extras). */
  extras?: Record<string, unknown>;
}

/**
 * Per-run collector. Call finalizeAndEmit exactly once from the single exit path
 * (`finally` or the dedicated emit guard). Empty diagnostics are valid.
 */
export class ProviderCliRunCollector {
  readonly provider: AgentProviderId;
  readonly runtime: ProviderCliRunRuntime;
  readonly model: string;
  readonly startedAt: number;
  readonly sandboxName: string | null;
  stdoutBytes = 0;
  stderrBytes = 0;
  private finalized = false;

  constructor(init: ProviderCliRunCollectorInit) {
    this.provider = init.provider;
    this.runtime = init.runtime;
    this.model = init.model;
    this.startedAt = init.startedAt ?? Date.now();
    this.sandboxName = init.sandboxName ?? null;
  }

  addStdoutBytes(n: number): void {
    if (n > 0) this.stdoutBytes += n;
  }

  addStderrBytes(n: number): void {
    if (n > 0) this.stderrBytes += n;
  }

  get alreadyFinalized(): boolean {
    return this.finalized;
  }

  finalize(input: ProviderCliRunFinalizeInput): ProviderCliRunDiagnostic {
    const diagnostics = redactSandboxCliDiagnostics(input.diagnostics ?? "").trim();
    const entry: ProviderCliRunDiagnostic = {
      provider: this.provider,
      runtime: this.runtime,
      model: this.model,
      elapsed_ms: Math.max(0, Date.now() - this.startedAt),
      stdout_bytes: this.stdoutBytes,
      stderr_bytes: this.stderrBytes,
      exit_code: input.exit_code,
      abort_reason: input.abort_reason ?? null,
      outcome: input.outcome,
      terminal_event: input.terminal_event,
      diagnostics,
      sandbox_name: this.sandboxName,
      cmd_id: input.cmd_id ?? null,
      ...(input.extras ?? {}),
    };
    return entry;
  }

  finalizeAndEmit(
    input: ProviderCliRunFinalizeInput,
    onCliDiagnostic?: ((entry: ProviderCliRunDiagnostic) => void) | null,
  ): ProviderCliRunDiagnostic | null {
    if (this.finalized) return null;
    this.finalized = true;
    const entry = this.finalize(input);
    emitProviderCliRunDiagnostic(entry);
    try {
      onCliDiagnostic?.(entry);
    } catch {
      // Durable sink must never break the CLI exit path.
    }
    return entry;
  }
}
