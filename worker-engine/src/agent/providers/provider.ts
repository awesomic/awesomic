import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";
import type { AgentExecutionProfile } from "@/agent/execution-profile.ts";
import type { ProviderUsageWindows } from "@/integrations/provider-subscription-contract.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { ProviderProcessGeneration, SandboxHandle } from "../../sandbox/backend.ts";
import type { CursorFakeBrokerAuthorization } from "../provider-auth/cursor-fake-broker.ts";
import type { ScriptedTurnAuthorization } from "../provider-auth/scripted-turns.ts";
import type { TurnTimingMarks } from "../turn-timing.ts";
import type { GitCredential } from "./git-credential-env.ts";
import type { NormalizedEvent } from "./normalized-event.ts";
import type { ProviderCliRunDiagnostic } from "./provider-cli-run-diagnostics.ts";

export type AgentReasoningEffort = "low" | "medium" | "high" | "xhigh";
export type AgentSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export const CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV = "SOMIC_CLAUDE_CODE_OAUTH_TOKEN_FILE";
export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
export const PROVIDER_AUTH_HOME_ENV = "HOME";

export type ProviderAuthInput =
  | { source: "studio" }
  | {
      source: "user_subscription";
      provider: "claude" | "codex";
      providerEnv: Readonly<Record<string, string>>;
      /** Exact loaded credential values scrubbed from provider-authored output. */
      redactionValues: readonly string[];
      /** SHA-256 of the materialized credential, used only by an authorized scripted executable. */
      scriptedCredentialSha256?: string;
      /**
       * Refreshes the mutable redaction set before durable assistant output.
       * Codex may rotate auth.json during a turn, so the original values alone
       * are not a complete output-sanitization boundary.
       */
      refreshRedactionValues?: () => Promise<void>;
      /**
       * Saves the provider's usage-window report for the personal account
       * behind this turn so Agent Settings can show it. Fire-and-forget: it
       * never throws and never delays the turn.
       */
      recordUsageWindows?: (windows: ProviderUsageWindows) => void;
    }
  | {
      /** A user-owned proxy endpoint: the official CLI is pointed at `baseUrl` and authenticates with `token`. */
      source: "custom_proxy";
      provider: "claude" | "codex";
      baseUrl: string;
      token: string;
      /** Exact loaded credential values scrubbed from provider-authored output. */
      redactionValues: readonly string[];
    };

export interface ProviderRunOpts {
  /** Server-owned purpose boundary. Human briefing is enforced again by every adapter. */
  executionProfile?: AgentExecutionProfile;
  providerSessionId: string | null;
  cwd: string;
  /** Flag-enabled chat-private provider/capability root. Cwd remains `cwd`. */
  chatContextRoot?: string | null;
  prompt: string;
  /**
   * Full standalone prompt to use if a resume fails and the provider self-heals
   * onto a FRESH thread. `prompt` may be a minimal "continue the existing session"
   * variant that assumes the resumed thread already holds the rules/context; on a
   * fresh thread that assumption is false, so the adapter swaps in this complete
   * prompt. Only consulted on the without-resume retry.
   */
  resumeFallbackPrompt?: string;
  /**
   * Lazy form of `resumeFallbackPrompt`. Sandboxed adapters await it only after
   * a native resume is confirmed stale, so a healthy resume never depends on a
   * context DB read. A rejected load must prevent the fresh retry from spawning.
   */
  loadResumeFallbackPrompt?: () => Promise<string>;
  abortSignal: AbortSignal;
  model?: string;
  reasoningEffort?: AgentReasoningEffort;
  /** Remaining server-derived spend allowance for this turn. Never prompt-visible. */
  maxBudgetUsd?: number;
  allowedTools?: string[];
  /** Provider-enforced hard denies; takes precedence over allowed tool discovery. */
  disallowedTools?: string[];
  mcpServers?: ClaudeSdkOptions["mcpServers"];
  settingSources?: ClaudeSdkOptions["settingSources"];
  permissionMode?: ClaudeSdkOptions["permissionMode"];
  sandboxMode?: AgentSandboxMode;
  skills?: ClaudeSdkOptions["skills"];
  agents?: ClaudeSdkOptions["agents"];
  /** When present, provider execution routes workspace/tool calls through this sandbox. */
  sandbox?: SandboxHandle | null;
  /** Root-only opaque process-tree boundary for a personal Vercel turn. */
  providerProcessGeneration?: ProviderProcessGeneration;
  /** Stateless `sbx_` bearer token for host proxy routes (Vercel microVMs). */
  sandboxProxyToken?: string;
  /** Per-audience broker tokens (`sbx_` on Vercel, revocable `rt_` on DigitalOcean). */
  sandboxProxyTokens?: RuntimeProxyTokens;
  /** Shared best-effort timing accumulator for this turn. */
  timingMarks?: TurnTimingMarks;
  /**
   * The turn's auth provenance. A child (run_agent, Agent Fusion) never inherits
   * the root's: it gets only its own provider's custom proxy, resolved for it
   * (`AgentCallRunnerOptions.resolveChildProviderAuth`), or none.
   */
  providerAuth?: ProviderAuthInput;
  /** Host-authorized local test transcript command. Never derived from provider input. */
  scriptedTurn?: ScriptedTurnAuthorization;
  /** Host-authorized local Cursor stream replay. Never derived from provider input. */
  cursorFakeBroker?: CursorFakeBrokerAuthorization;
  /** Immutable server-derived outer filesystem authority. */
  filesystemPolicy?: AgentFilesystemPolicy;
  /**
   * The GitHub credential bound to this turn, resolved server-side: the message
   * author's own connection (Apps → GitHub → Your GitHub). Adapters
   * never read it directly — they pass it to `gitCredentialEnvironment`, which
   * owns the (worker-authored) config pair and commit identity git runs with.
   * Absent when no GitHub credential applies, and git then behaves as before.
   */
  gitCredential?: GitCredential | null;
  /**
   * Keychain keys this turn may read, resolved server-side (`queue/turn-keychain.ts`).
   * Adapters lay it under the finished child env with `withKeychainUnderlay`, so
   * the runtime's own names always win. Root turns only: never forwarded to Fusion children.
   */
  keychainEnv?: Readonly<Record<string, string>>;
  /**
   * Optional durable sink for the finalized CLI run diagnostic. Adapters call
   * this once per CLI termination; they must not invent SQL themselves.
   * Failures inside the callback must not break the exit path.
   */
  onCliDiagnostic?: (entry: ProviderCliRunDiagnostic) => void;
}

export interface ProviderRunResult {
  events: AsyncIterable<NormalizedEvent>;
  /** Resolves only after the provider process has stopped and its output stream has drained. */
  interrupt(): Promise<void>;
}

/**
 * The only broker credentials a Cursor-backed daily Memory refresh may carry.
 * This deliberately is not a RuntimeProxyTokens variant: ordinary agent turns
 * keep their full, existing bundle while refresh receives no tool authority.
 */
export interface CursorMemoryRefreshProxyTokens {
  readonly sessionId: string;
  readonly turnId: string;
  readonly llmCursor: string;
}

/** Cursor-only invocation boundary for a non-chat daily Memory refresh. */
export interface CursorMemoryRefreshProviderRunOpts extends ProviderRunOpts {
  readonly sandboxProxyTokens?: never;
  readonly cursorMemoryRefreshProxyTokens: CursorMemoryRefreshProxyTokens;
}

export interface CursorMemoryRefreshProviderRunResult extends ProviderRunResult {
  /**
   * Server-requested route encoded into the pinned Cursor CLI invocation.
   * Cursor's NDJSON does not report a provider-resolved model, so this is an
   * argv constraint, not a claim about an independently observed model.
   */
  readonly routeConstraint: {
    readonly provider: "cursor";
    readonly requestedModel: string;
    readonly cliModel: string;
    readonly fallbackAllowed: false;
  };
}

export interface CursorMemoryRefreshAgentProvider {
  readonly id: "cursor";
  run(opts: CursorMemoryRefreshProviderRunOpts): CursorMemoryRefreshProviderRunResult;
}

export interface AgentProvider {
  readonly id: AgentProviderId;
  run(opts: ProviderRunOpts): ProviderRunResult;
}

export async function resolveResumeFallbackPrompt(opts: ProviderRunOpts): Promise<string> {
  if (opts.loadResumeFallbackPrompt) return opts.loadResumeFallbackPrompt();
  if (opts.resumeFallbackPrompt !== undefined) return opts.resumeFallbackPrompt;
  throw new Error("Fresh provider retry requires a standalone task-history prompt");
}
