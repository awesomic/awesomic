/**
 * Single conversation turn against the selected AgentProvider.
 *
 * Each call to `runAgentTurn()`:
 *   1. Starts a recursive workspace watcher on the cwd. Every FS change
 *      becomes a `file_write` envelope.
 *   2. Issues one provider run (`ClaudeProvider` or `CodexProvider`). Each
 *      provider event becomes one or more envelopes.
 *   3. Yields envelopes in the order they arrive, threading watcher
 *      events and SDK events through a single queue.
 *   4. On exit, surfaces the provider's returned session/thread id so the
 *      caller can persist it for the next turn's resume.
 *
 * Lifecycle envelopes:
 *   * provider `session.started`   → `lifecycle: running`.
 *   * provider settlement completes `done`; the worker owns the user-visible
 *     terminal lifecycle after sandbox pull and Studio post-turn finalization.
 *
 * The function is an AsyncGenerator. The caller advances it; back-pressure
 * is implicit (a slow consumer simply leaves events in the queue, never
 * dropping them). On the consumer's `return()` we abort the SDK call,
 * stop the watcher, and drain any pending queue items.
 */

import type { SDKMessage, Options as SdkOptions } from "@anthropic-ai/claude-agent-sdk";

/** Callable SDK shape used by `runAgentTurn`. Injectable for tests. */
export type QueryFn = (params: {
  prompt: string | AsyncIterable<unknown>;
  options?: SdkOptions;
}) => AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };

import { randomUUID } from "node:crypto";
import type { AgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { type AgentExecutionProfile, assertExecutionProfileSupported } from "@/agent/execution-profile.ts";
import { routeRefusalMessage } from "@/agent/model-capabilities/refusal-copy.ts";
import { fitDerivedEffortToTrial, type TrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { CursorFakeBrokerAuthorization } from "@/agent/provider-auth/cursor-fake-broker.ts";
import {
  customProxyAuthRejection,
  customProxyRejectionAfterThrow,
  customProxyRejectionCause,
} from "@/agent/provider-auth/custom-proxy-rejection.ts";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import {
  providerSubscriptionStreamError,
  redactCustomProxyError,
  sanitizePersonalProviderError,
  sanitizePersonalProviderEvent,
} from "@/agent/provider-auth/failure-classifier.ts";
import type { ScriptedTurnAuthorization } from "@/agent/provider-auth/scripted-turns.ts";
import {
  studioBillingSubagentEvent,
  studioProviderBillingRefusal,
} from "@/agent/provider-auth/studio-provider-billing.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { agentTurnAbortError, isIntentionalAgentTurnInterruption } from "@/queue/agent-turn-abort-disposition.ts";
import { classifyAgentTurnFailureError, findRouteRefusalReason } from "@/queue/agent-turn-failure-cause.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  AgentEventType,
  AgentMessageDeltaEnvelope,
  AgentProviderId,
  FileWritePayload,
  PromptAppPayload,
} from "@/shared/types/events.ts";
import {
  AGENT_MESSAGE_DELTA_EVENT,
  PROVIDER_AUTH_PROVENANCE_FIELD_NAMES,
  PROVIDER_INIT_SUMMARY_FIELD_NAMES,
  RUNTIME_BACKEND_PROVENANCE_FIELD_NAME,
} from "@/shared/types/events.ts";
import {
  isPrivateFsOperationIndeterminateError,
  type ProviderProcessGeneration,
  type SandboxHandle,
} from "../sandbox/backend.ts";
import { isFusionSynthesizerUpgradeAllowed } from "./agent-call/fusion-model-allowlist.ts";
import {
  isParentModelOutput,
  type PendingFusionSynthesis,
  pendingFusionSynthesisReply,
  type SettledFusionPanel,
  withPendingFusionSynthesis,
} from "./agent-call/fusion-pending-synthesis.ts";
import { type FusionSynthesizerUpgrade, resolveFusionSynthesizerUpgrade } from "./agent-call/fusion-synthesis.ts";
import { type AgentFusionTurnPlan, runAgentFusionPanel } from "./agent-call/fusion-turn-plan.ts";
import type {
  AgentCallChildAuthRequest,
  AgentCallChildExecution,
  AgentCallChildProviderAuth,
  AgentCallChildProviderObservation,
  AgentCallChildUnreportedUsage,
  AgentCallChildUsage,
  AgentCallRouteRequest,
} from "./agent-call/runner.ts";
import { lazyTurnAgentCallRunner } from "./agent-call/turn-runner.ts";
import type { ArtifactContext } from "./artifact-context.ts";
import { VIDEO_STUDIO_MCP_SERVER } from "./capabilities/video-studio-tool.ts";
import type { ConnectedAgentTool } from "./mcp-bindings.ts";
import {
  accumulateMessageDelta,
  flushPendingMessageDelta,
  type MessageDeltaThrottleState,
} from "./message-delta-throttle.ts";
import { mountedMcpServerKeys as deliverableMcpServerKeys } from "./mounted-mcp-server-keys.ts";
import {
  isNextTurnQuestionToolResult,
  isQuestionToolName,
  questionToolCallKey,
  shouldCloseProviderAfterNextTurnQuestion,
} from "./next-turn-question-close.ts";
import { sanitizeProjectGitConfig } from "./project-git-config-sanitize.ts";
import type { PromptAttachment } from "./prompt-attachments.ts";
import { ProviderRunRecordError } from "./provider-run-record-error.ts";
import { ClaudeProvider, type ClaudeQueryFn } from "./providers/claude/adapter.ts";
import { codexSandboxMcpDelivery } from "./providers/codex/adapter.ts";
import { reportsCumulativeUsage } from "./providers/cumulative-usage-delta.ts";
import { cursorCliModel } from "./providers/cursor/cli-args.ts";
import { resolveCursorStudioMcpDelivery } from "./providers/cursor/mcp-config.ts";
import { formatCursorMcpUnsupported } from "./providers/cursor/mcp-registry.ts";
import {
  GITHUB_AGENT_TOOL_SLUG,
  type GitCredential,
  githubAccessRule,
  githubAccessWithoutMcp,
  githubAttributionRule,
} from "./providers/git-credential-env.ts";
import {
  CONTEXT_OBSERVED_EVENT,
  type NormalizedEvent,
  PROVIDER_USAGE_WINDOWS_EVENT,
  type ProviderOperationalFailureKind,
  type TokenUsage,
} from "./providers/normalized-event.ts";
import type { AgentProvider, AgentReasoningEffort, ProviderAuthInput } from "./providers/provider.ts";
import type { AgentProviderRegistry } from "./providers/registry.ts";
import { inSandboxMcpDelivery, withImagegenTemporaryRoot } from "./providers/sandbox-mcp.ts";
import {
  type RunAgentTurnHostHandle,
  type RunAgentTurnHostInput,
  registerRunAgentTurnHost,
} from "./run-agent/turn-host.ts";
import { elideInlineImageData, truncateLargeToolInput } from "./transcript-media.ts";
import { type TurnSettlement, TurnSettlementTracker } from "./turn-settlement.ts";
import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "./turn-timing.ts";
import {
  createTurnTouchedFileTracker,
  ownWriteFileEvent,
  type TurnTouchedFile,
  type TurnWriteToolMutation,
  turnWriteToolMutationFromToolUse,
  workspaceWriteShasFromToolResult,
} from "./turn-touched-files.ts";
import { TurnToolCallLedger } from "./turn-unfinished-tools.ts";
import { appendUsageDelta, createUsageAccumulator, resolveUsage, snapshotUsage } from "./usage-accumulator.ts";
import { assertNativeVideoStudioRuntimeAvailable, type VideoSelectionContext } from "./video-selection-context.ts";

export { type BuildWorkspacePromptOptions, buildWorkspacePrompt } from "./workspace-prompt.ts";

import {
  createTurnSecretMask,
  REDACTED_KEYCHAIN_VALUE,
  registerActiveTurnSecretMask,
  type TurnSecretMask,
} from "@/shared/turn-secret-mask.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "./turn-start.ts";
import { type WorkspacePromptContext, type WorkspaceWatcher, watchWorkspace } from "./workspace.ts";
import type { WorkspaceIgnoreRules } from "./workspace-ignore-rules.ts";
import { type BuildWorkspacePromptOptions, buildWorkspacePrompt } from "./workspace-prompt.ts";

/**
 * What a GitHub token printed during a turn reads as in the saved chat. Spaces,
 * not underscores: the viewer's own tool-preview mask skips a value that starts
 * with `[REDACTED` followed by a word boundary, and masks anything else again.
 */
export const REDACTED_GIT_CREDENTIAL = "[REDACTED GITHUB TOKEN]";

const log = createLogger("agent-loop");

/** Subagent type (yaml/`.claude/agents` `name`) that mutates the project Files library. */
const FILE_ORGANIZER_AGENT_TYPE = "file-organizer";

const FILE_ORGANIZER_NOOP_MESSAGE =
  "The file organizer finished without changing anything — no folders were created and no files were moved, renamed, or deleted. Your Files are unchanged. Please try again, and if it keeps happening let the team know.";

export interface PreparedProviderExecution {
  providerAuth?: ProviderAuthInput;
  scriptedTurn?: ScriptedTurnAuthorization;
  cursorFakeBroker?: CursorFakeBrokerAuthorization;
  /** Final root authority after trusted credential materialization. */
  filesystemPolicy?: AgentFilesystemPolicy;
  /** Root-only opaque personal-provider process boundary. */
  providerProcessGeneration?: ProviderProcessGeneration;
}

export interface RunAgentTurnInput {
  /** Closed server-derived execution purpose; never accepted from provider or prompt input. */
  executionProfile?: AgentExecutionProfile;
  /** UUID of the row in `agent_sessions`. Populates every envelope. */
  sessionId: string;
  /** Durable user-message identity used for redelivery-safe Fusion billing keys. */
  turnMessageId?: string;
  /**
   * Agent Fusion proposals an earlier turn of this chat saved because its
   * parent never ran (`agent-call/fusion-pending-synthesis.ts`). The parent
   * combines them ahead of this turn's request.
   */
  pendingFusionSynthesis?: PendingFusionSynthesis | null;
  /** The parent launched with `pendingFusionSynthesis`: the worker clears it so it is combined once. */
  onSavedFusionPanelDelivered?: () => Promise<void>;
  /** SDK's previous session id; pass `null` for the first turn. */
  sdkSessionId: string | null;
  /** Provider-native previous session/thread id; overrides sdkSessionId when set. */
  providerSessionId?: string | null;
  /** Selected provider. Defaults to Claude for compatibility with older tests. */
  provider?: AgentProvider;
  /** Provider registry for Agent Fusion child calls. Used by tests and provider overrides. */
  agentProviderRegistry?: AgentProviderRegistry;
  /**
   * Fired once per settled Agent Fusion child with its own provider/model/usage,
   * so the host can bill each child as its own usage row and feed the session
   * cost guard. Without it, Fusion child spend is unmetered.
   */
  onAgentCallUsage?: (usage: AgentCallChildUsage) => unknown | Promise<unknown>;
  /**
   * Fired after each accepted Agent Fusion child usage.delta with a running
   * accumulated snapshot. Used for live cost-guard estimates only; final child
   * billing still happens through onAgentCallUsage after settlement.
   */
  onAgentCallUsageDelta?: (usage: AgentCallChildUsage) => unknown | Promise<unknown>;
  /** A child whose provider reported no usage, with its transcript by size; never spend. */
  onAgentCallUnreportedUsage?: (usage: AgentCallChildUnreportedUsage) => unknown | Promise<unknown>;
  /** Claims a routed Fusion child before any paid provider execution. */
  onAgentCallBeforeExecution?: (execution: AgentCallChildExecution) => boolean | Promise<boolean>;
  /** Persists a typed provider-health observation for a Fusion child attempt. */
  onAgentCallProviderObservation?: (observation: AgentCallChildProviderObservation) => unknown | Promise<unknown>;
  /** Shared Cursor-first policy for dynamic Fusion children. */
  resolveAgentCallExecutionRoute?: (
    input: AgentCallRouteRequest,
  ) => Promise<import("./providers/cursor/routing.ts").CursorFirstExecutionRoute>;
  /** A child's own custom proxy for its provider; null keeps it Studio-funded. */
  resolveAgentCallProviderAuth?: (request: AgentCallChildAuthRequest) => Promise<AgentCallChildProviderAuth | null>;
  /** Whether a child of this provider would run on its own proxy, asked without opening it. */
  agentCallHasOwnProxy?: (provider: AgentProviderId, model: string | undefined) => Promise<boolean>;
  /** Serves `run_agent` for this turn on this worker (`run-agent/turn-host.ts`). Absent: the tool is not mounted. */
  runAgentHost?: RunAgentTurnHostInput;
  /** Absolute path to the task's seeded workspace. Becomes SDK's cwd. */
  cwd: string;
  /** Host mirror watched for durable file events when runtime cwd is remote-physical. */
  hostWorkspaceRoot?: string;
  /** Whether the project Drive holds `.git`; set on a Drive turn, where the host folder is only a cache. */
  workspaceHasGitRepository?: boolean;
  /**
   * Whether every write into the watched folder is this turn's (default true).
   * False when other chats save into the same folder during this turn, so a
   * host write proves nothing about this turn; its files then come from the
   * provider's own events and the post-turn pull.
   */
  watchWorkspace?: boolean;
  /** Flag-enabled chat-private provider/capability root. Cwd remains `cwd`. */
  chatContextRoot?: string | null;
  /** Current-chat brief/design injected instead of root workspace files. */
  workspacePromptContext?: WorkspacePromptContext | null;
  /** User-authored prompt for this turn. */
  prompt: string;
  userProfileContext?: BuildWorkspacePromptOptions["userProfileContext"];
  /** Structured files attached to the user-authored prompt. */
  promptAttachments?: PromptAttachment[];
  /** Video Studio selection carried on the user-authored prompt. */
  promptVideoContext?: VideoSelectionContext | null;
  /** Artifact bundle/file visible for the user-authored prompt. */
  promptArtifactContext?: ArtifactContext | null;
  /** Aborts both the SDK call and the watcher. */
  abortSignal: AbortSignal;
  /** Highest seq already persisted in `agent_messages`. Default 0. */
  startSeq?: number;
  /** Top-level model. Defaults to the claude provider default (claude-sonnet-5). */
  model?: string;
  /** OpenAI/Codex reasoning effort for this turn. */
  reasoningEffort?: AgentReasoningEffort;
  /**
   * The free trial's policy for this turn, when the person who sent it runs on
   * a trial. Every child of this turn (a Fusion proposer, one the root asked
   * for) is judged against it on its own model, so a tier the ROOT's model
   * pins cannot be inherited by a child the trial caps lower.
   */
  trialModelPolicy?: TrialModelPolicy | null;
  /** Remaining server-derived spend allowance for this turn. Never rendered into a prompt. */
  maxBudgetUsd?: number;
  /** Max time with no emitted provider/tool/file events before the turn fails recoverably.
   *  Armed only while no tool is in flight: a silent provider stream is a hang, but a
   *  silent tool (a long build, image/video generation) is work and runs until Stop. */
  idleTimeoutMs?: number;
  /** Tools the main agent may call. Defaults to a safe baseline. */
  allowedTools?: string[];
  /** Tools the provider must hard-deny even when the attached MCP advertises them. */
  disallowedTools?: string[];
  /** Mcp servers config — pass an empty object to skip MCP wiring. */
  mcpServers?: SdkOptions["mcpServers"];
  /** Override the SDK's setting source. Defaults to `["project"]`. */
  settingSources?: SdkOptions["settingSources"];
  /** Override the SDK's permission mode. Defaults to `"acceptEdits"`. */
  permissionMode?: SdkOptions["permissionMode"];
  /** Skills to load into the session. Claude: 'all' loads all from .claude/skills/. Codex: prompt-injected. */
  skills?: SdkOptions["skills"];
  /** Programmatic subagent definitions (Claude only). Each entry defines MCP servers + skills for a subagent. */
  agents?: SdkOptions["agents"];
  /** Sanitized worker preflight report shown to the root agent. */
  runtimeCapabilityPrompt?: string;
  /** Agent Tools connected to the task; the prompt announces only those this turn mounts. */
  connectedAgentTools?: readonly ConnectedAgentTool[];
  /** Apps the user picked with `/` on this turn; the prompt names only mounted ones. */
  mentionedApps?: readonly PromptAppPayload[];
  /** Actor-authorized saved Studio Skill catalog materialized for this turn. */
  savedSkillCatalogStatus?: BuildWorkspacePromptOptions["savedSkillCatalogStatus"];
  /** Server-selected runtime used for backend-specific prompt safety boundaries. */
  runtimeBackendKind?: RuntimeBackendKind;
  /** True when that preflight digest changed since the provider's previous turn. */
  includeRuntimeCapabilityPromptOnResume?: boolean;
  /** Override the `query()` SDK call. Used by tests to inject a fake stream. */
  queryFn?: QueryFn;
  /** Override the workspace watcher. Used by tests to skip FS watching. */
  watcherFactory?: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher;
  /** Lets in-process tools emit through this turn's seq allocator and queue. */
  externalEventRegistry?: AgentExternalEventRegistry;
  /** When present, provider execution routes workspace/tool calls through this sandbox. */
  sandbox?: SandboxHandle | null;
  /**
   * Lazily adds task-level history at the fresh provider-attempt boundary.
   * It runs after current-prompt Agent Fusion and is also reused for isolated
   * resume self-heal. A failure is prompt-critical and aborts the attempt.
   */
  loadFreshProviderPrompt?: (currentPrompt: string) => Promise<string>;
  /**
   * This run resumes a provider run of the same turn that dropped. Background
   * work the provider reports lost with that earlier process was started in
   * this turn, so its row is closed as a failure; in any other run the work
   * belonged to an earlier turn, whose interruption already shows the loss.
   */
  continuesDroppedRun?: boolean;
  /** Stateless `sbx_` bearer token for host proxy routes (Vercel microVMs). */
  sandboxProxyToken?: string;
  /** Per-audience revocable `rt_` broker tokens (DigitalOcean runtimes). */
  sandboxProxyTokens?: RuntimeProxyTokens;
  /** A project VM turn's `ignore` rules, which an isolated child's copy leaves out. */
  workspaceIgnore?: WorkspaceIgnoreRules;
  /** Invoked after each per-inference usage.delta with the running per-turn token
   *  totals — lets the worker sample live cost mid-turn for the cost guardrail.
   *  Async observers are awaited before the provider stream advances so durable
   *  containment can checkpoint spend progressively. Rejections are isolated
   *  because bookkeeping cannot break a turn directly. */
  onUsageDelta?: (
    snapshot: {
      model?: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
    },
    signal: AbortSignal,
  ) => void | Promise<void>;
  /** Shared best-effort timing accumulator owned by the worker. */
  timingMarks?: TurnTimingMarks;
  /** Attach sanitized provider init context to this Studio session's first running lifecycle. */
  includeProviderInitSummary?: boolean;
  /** Root-only auth provenance; Agent Fusion children stay Studio-funded. */
  providerAuth?: ProviderAuthInput;
  /** Host-authorized local scripted transcript; never provider or prompt selected. */
  scriptedTurn?: ScriptedTurnAuthorization;
  /** Host-authorized local Cursor stream replay; never provider or prompt selected. */
  cursorFakeBroker?: CursorFakeBrokerAuthorization;
  /** Auth-free server-derived authority used by Fusion and Studio-funded roots. */
  filesystemPolicy?: AgentFilesystemPolicy;
  /** GitHub credential for this turn, resolved server-side. See ProviderRunOpts. */
  gitCredential?: GitCredential | null;
  /** Root turn's keychain (`queue/turn-keychain.ts`): env for the provider, values for the mask, agent paragraph. */
  keychain?: {
    env: Readonly<Record<string, string>>;
    maskValues: readonly string[];
    /** Chat-visible output masks these; defaults to every `maskValues` entry. */
    chatMaskValues?: readonly string[];
    prompt: string | null;
  };
  /** Persisted selection source used for provenance if lazy materialization fails. */
  providerAuthSource?: ProviderAuthInput["source"];
  /**
   * Materializes root-only personal auth after Studio-funded Agent Fusion
   * children have settled, so children never share a runtime containing the
   * root credential.
   */
  prepareProviderExecution?: () => Promise<PreparedProviderExecution | undefined>;
  /** Publishes live-only text without allocating a durable transcript sequence. */
  onMessageDelta?: (envelope: AgentMessageDeltaEnvelope) => void;
  /** Durable last CLI run diagnostic (provider_options.cli_run_diagnostics). */
  onCliDiagnostic?: (entry: import("./providers/provider-cli-run-diagnostics.ts").ProviderCliRunDiagnostic) => void;
  /**
   * Fired once this turn holds a live provider run handle, with the provider
   * and model that actually run.
   *
   * The `running` lifecycle envelope cannot answer "did the provider get a
   * request?". On the personal-auth Claude/Codex path it is pushed BEFORE
   * `provider.run` and then suppresses `session.started`, so it asserts that
   * execution began while the CLI has not been invoked. This fires after the
   * last pre-provider abort check AND after `provider.run` returned, so neither
   * a cancelled turn nor an adapter that refuses synchronously (Cursor's
   * confinement guard) can claim a hand-off that did not happen. `model` is the
   * turn's model after any Fusion synthesizer escalation, not the requested one.
   */
  onProviderExecutionStarted?: (execution: { provider: AgentProviderId; model: string | null }) => void;
  /**
   * Awaited once, after the last pre-provider abort check and before the
   * provider is launched, so a redelivery after a worker crash finds the run
   * recorded however early the crash came. A rejection fails the turn before
   * anything is launched.
   */
  onProviderRunLaunching?: () => Promise<void>;
}

export interface RunAgentTurnResult {
  /** Async stream of envelopes. Caller `for await` to consume. */
  events: AsyncGenerator<AgentEventEnvelope, void, void>;
  /**
   * Resolves AFTER the events generator finishes. Contains the SDK's
   * session/thread id (or null if provider never emitted one) and any
   * terminal error so the caller can flip session status accordingly.
   */
  done: Promise<{
    providerSessionId: string | null;
    providerModel?: string | null;
    sdkSessionId: string | null;
    error: Error | null;
    /**
     * For providers whose result is a running total, the raw parts behind `usage`:
     * `providerTotal` is the terminal result exactly as reported (absent when the
     * turn ended, by error or Stop, before a result) and `streamUsage` is this
     * turn's own summed stream deltas (absent when none arrived).
     */
    usage: (TokenUsage & { model: string; costUsd?: number } & CumulativeUsageParts) | null;
    budgetPaused: boolean;
    settlement: TurnSettlement;
    touchedFiles: TurnTouchedFile[];
    /**
     * The root agent's latest request prompt this turn, from the provider's
     * last `context.observed` event — the session's real context size for the
     * auto-compaction trigger. Null when the provider reported none.
     */
    turnContextTokens: number | null;
  }>;
}

const DEFAULT_ALLOWED_TOOLS: readonly string[] = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebSearch",
  "WebFetch",
  "Task",
  // Planning tools — see runtime-config.ts: 0.3.x replaced `TodoWrite` with Task tools.
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
];

/** Raw parts of a turn's usage, kept for providers whose result is a running total. */
export interface CumulativeUsageParts {
  providerTotal?: TokenUsage & { costUsd?: number };
  streamUsage?: TokenUsage;
}

type TerminalNormalizedEvent =
  | Extract<NormalizedEvent, { type: "session.completed" }>
  | Extract<NormalizedEvent, { type: "session.error" }>
  | Extract<NormalizedEvent, { type: "session.budget_exceeded" }>;
export function runAgentTurn(input: RunAgentTurnInput): RunAgentTurnResult {
  // The GitHub token rides the agent's environment, so anything the agent runs
  // can print it (`env`, a verbose git error, a provider CLI's stderr in a thrown
  // error). It is masked at the loop's two exits — `enqueue`, the only way into
  // the persisted queue, and the live text deltas, through a streaming redactor
  // so a token split across deltas never shows — so no path into the saved chat
  // or a viewer's screen skips it. The provider's own model has
  // already seen the raw output; that cannot be closed while the agent can read
  // its env.
  // Keychain values ride the same env. Errors and Sentry (the active mask) take
  // every keychain value; chat output skips entries named as plain settings (a
  // team slug, a port) so ordinary mentions of them are not rewritten into the label.
  const gitToken = input.gitCredential?.token.trim();
  const gitSecrets = gitToken ? [{ value: gitToken, replacement: REDACTED_GIT_CREDENTIAL }] : [];
  const keychainValues = input.keychain?.maskValues ?? [];
  const toKeychainSecret = (value: string) => ({ value, replacement: REDACTED_KEYCHAIN_VALUE });
  const secretMask = createTurnSecretMask([...gitSecrets, ...keychainValues.map(toKeychainSecret)]);
  const chatMask = createTurnSecretMask([
    ...gitSecrets,
    ...(input.keychain?.chatMaskValues ?? keychainValues).map(toKeychainSecret),
  ]);
  const releaseSecretMask = registerActiveTurnSecretMask(secretMask);
  let started = false;
  try {
    const turn = startAgentTurn(input, secretMask, chatMask, releaseSecretMask);
    started = true;
    return turn;
  } finally {
    // A started turn releases the mask when its stream finishes; a setup throw never gets there.
    if (!started) releaseSecretMask();
  }
}

function startAgentTurn(
  input: RunAgentTurnInput,
  secretMask: TurnSecretMask,
  /** Chat-visible output (persisted events, live deltas): plain-setting keychain values left as-is. */
  chatMask: TurnSecretMask,
  releaseSecretMask: () => void,
): RunAgentTurnResult {
  const rootProviderId = input.provider?.id ?? "claude";
  assertExecutionProfileSupported(rootProviderId, input.executionProfile ?? "task_execution");
  let seq = input.startSeq ?? 0;
  const toolCalls = new TurnToolCallLedger();
  const queue: AgentEventEnvelope[] = [];
  let pending: ((value: undefined) => void) | null = null;
  let streamDone = false;
  // Closes after `streamDone`, once run_agent children have settled: until then they may still report.
  let queueClosed = false;
  let streamError: Error | null = null;
  let providerSessionId: string | null = input.providerSessionId ?? input.sdkSessionId ?? null;
  let finalUsage: (TokenUsage & { model: string; costUsd?: number } & CumulativeUsageParts) | null = null;
  let budgetPaused = false;
  const settlementTracker = new TurnSettlementTracker(rootProviderId, input.abortSignal.aborted);
  const touchedFileTracker = createTurnTouchedFileTracker(input.hostWorkspaceRoot ?? input.cwd, input.cwd);
  // Shared token/cost accumulation owns the SDK duplicate-collapse rule and
  // provider-reported per-step cost accounting. Keeping it outside this 1500+
  // LOC loop also lets Agent Fusion children apply the exact same contract.
  const usageAccumulator = createUsageAccumulator();
  let observedContextTokens: number | null = null;
  let providerModel: string | null = input.model ?? null;
  let watcher: WorkspaceWatcher | null = null;
  let unregisterExternalEvents: (() => void) | null = null;
  let runAgentHost: RunAgentTurnHostHandle | null = null;
  let activeRun: { interrupt(): Promise<void> } | null = null;
  let aborted = false;
  let providerErrorShutdownInProgress = false;
  let terminalEventProvisional = false;
  let nextTurnQuestionObserved = false;
  let doneResolved = false;
  let finishPromise: Promise<void> | null = null;
  let providerRunStartedAt: number | null = null;
  let pendingUsageObservation: Promise<void> | null = null;
  const usageObservationAbortController = new AbortController();
  let firstAssistantRecorded = false;
  let providerInitSummaryAttached = false;
  let providerAuthLifecyclePushed = false;
  // The transcript draws one "where this ran" line per lifecycle that names the
  // runtime, so only the turn's first running lifecycle carries it. A turn can
  // emit several: Cursor reports its launch and then its native session, and a
  // Studio/personal-auth turn follows its auth lifecycle with the init summary.
  let runtimeProvenanceNamed = false;
  const runtimeProvenanceOnce = () => {
    if (!input.runtimeBackendKind || runtimeProvenanceNamed) return {};
    runtimeProvenanceNamed = true;
    return { [RUNTIME_BACKEND_PROVENANCE_FIELD_NAME]: input.runtimeBackendKind };
  };
  let providerAuth = input.providerAuth;
  let scriptedTurn = input.scriptedTurn;
  let cursorFakeBroker = input.cursorFakeBroker;
  let filesystemPolicy = input.filesystemPolicy;
  let providerProcessGeneration: ProviderProcessGeneration | undefined;
  const currentProviderAuthSource = () => providerAuth?.source ?? input.providerAuthSource;
  const messageDeltaThrottle = new Map<
    string,
    {
      state: MessageDeltaThrottleState;
      timer: ReturnType<typeof setTimeout> | null;
    }
  >();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const idleTimeoutMs = Math.max(0, Math.floor(input.idleTimeoutMs ?? 0));
  // Open tool calls and their tool_use rows (`TurnToolCallLedger`).
  const toolCallKey = questionToolCallKey;
  const questionToolUseIds = new Set<string>();
  const workspaceMutationByToolUseId = new Map<string, TurnWriteToolMutation>();

  // Fix C (anti-fabrication): a file-organizer sub-run that executes zero tools yet
  // "reports" success must not stand — the SDK task_notification carries the sub-run's
  // real tool_use count, and the sub-run's type is only on task_started, so remember the
  // type by subagentId (task_id, shared across started/completed) to check it at completion.
  const subagentTypeById = new Map<string, string | undefined>();

  function wake(): void {
    if (pending) {
      const r = pending;
      pending = null;
      r(undefined);
    }
  }

  /** The one way into the persisted queue, so every saved row is masked. */
  function enqueue(env: AgentEventEnvelope): void {
    queue.push({ ...env, content: chatMask.maskDeep(env.content) });
  }

  function pushEnvelope(env: AgentEventEnvelope): void {
    if (queueClosed) return;
    enqueue(env);
    resetIdleTimer();
    wake();
  }

  function emitFileWrite(payload: FileWritePayload): void {
    touchedFileTracker.observe({ path: payload.path, deleted: Boolean(payload.deletedAt) });
    for (const env of normalizedToEnvelopes({ ...payload, type: "file_write" })) pushEnvelope(env);
  }

  function clearIdleTimer(): void {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  // One streaming redactor per live message: a token split across two deltas is
  // held back until it can be masked whole. Dropped with the message's throttle,
  // like any pending delta text; the persisted message is masked whole anyway.
  const deltaRedactors = new Map<string, ReturnType<typeof chatMask.stream>>();

  function publishMessageDelta(messageId: string, rawDelta: string): void {
    let redactor = deltaRedactors.get(messageId);
    if (!redactor) {
      redactor = chatMask.stream();
      deltaRedactors.set(messageId, redactor);
    }
    const textDelta = redactor.push(rawDelta);
    if (!textDelta) return;
    try {
      input.onMessageDelta?.({
        type: AGENT_MESSAGE_DELTA_EVENT,
        sessionId: input.sessionId,
        messageId,
        textDelta,
      });
    } catch (error) {
      log.warn("message delta publish failed", {
        session_id: input.sessionId,
        message_id: messageId,
        error: String(error),
      });
    }
  }

  function clearMessageDeltaThrottle(messageId: string): void {
    deltaRedactors.delete(messageId);
    const current = messageDeltaThrottle.get(messageId);
    if (!current) return;
    if (current.timer !== null) clearTimeout(current.timer);
    messageDeltaThrottle.delete(messageId);
  }

  function clearAllMessageDeltaThrottles(): void {
    deltaRedactors.clear();
    for (const current of messageDeltaThrottle.values()) {
      if (current.timer !== null) clearTimeout(current.timer);
    }
    messageDeltaThrottle.clear();
  }

  function scheduleMessageDeltaFlush(
    messageId: string,
    current: {
      state: MessageDeltaThrottleState;
      timer: ReturnType<typeof setTimeout> | null;
    },
    delayMs: number,
  ): void {
    if (current.timer !== null) return;
    current.timer = setTimeout(
      () => {
        current.timer = null;
        if (streamDone || aborted || messageDeltaThrottle.get(messageId) !== current) return;

        const result = flushPendingMessageDelta(current.state, performance.now());
        current.state = result.state;
        if (result.flushedText) publishMessageDelta(messageId, result.flushedText);
        if (result.nextFlushInMs !== null) {
          scheduleMessageDeltaFlush(messageId, current, result.nextFlushInMs);
        }
      },
      Math.max(0, Math.ceil(delayMs)),
    );
    current.timer.unref?.();
  }

  function resetIdleTimer(): void {
    if (idleTimeoutMs <= 0 || streamDone || terminalEventProvisional) return;
    clearIdleTimer();
    // A tool in flight (a long build, image/video gen) is silent between tool_use
    // and tool_result — that is work, not a hang, so it runs until Stop.
    if (toolCalls.size > 0) return;
    idleTimer = setTimeout(() => {
      const message = `Agent turn made no progress for ${idleTimeoutMs}ms; aborting the provider stream.`;
      // The deadline is the worker's own observation — this timer fired here, in
      // this loop, regardless of which provider was streaming. Unlike an adapter's
      // `session.error` (only Cursor emits `operationalFailureKind`), it needs no
      // provider-side evidence, so every provider records the same cause. Leaving
      // it null for non-Cursor providers is what lands an identical give-up in the
      // admin dashboard's `other` bucket instead of `timeout_giveup`.
      failStream(new Error(message), message, "no_progress");
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function resolveDoneOnce(): void {
    if (doneResolved) return;
    doneResolved = true;
    // A turn that ended before any terminal event (the user's Stop, a crash)
    // still used every model call it reported. A running-total provider (Claude,
    // Codex) carries those calls into its next result, which the worker diffs
    // against the stored total, so recording them here would bill them twice;
    // any other provider loses them unless they are kept here.
    if (!finalUsage && usageAccumulator.sawUsageDelta && !reportsCumulativeUsage(rootProviderId)) {
      finalUsage = resolveFinalUsage(undefined, undefined, undefined);
    }
    doneResolvers.resolve({
      providerSessionId,
      providerModel,
      sdkSessionId: providerSessionId,
      // Feeds the worker's error row, task status and logs: masked like every event.
      error: secretMask.maskError(streamError),
      usage: finalUsage,
      budgetPaused,
      settlement: settlementTracker.settlement(),
      touchedFiles: touchedFileTracker.snapshot(),
      turnContextTokens: observedContextTokens,
    });
  }

  function finishStream(): Promise<void> {
    if (finishPromise) return finishPromise;
    streamDone = true;
    usageObservationAbortController.abort();
    clearIdleTimer();
    clearAllMessageDeltaThrottles();
    unregisterExternalEvents?.();
    unregisterExternalEvents = null;
    // Every exit path: the root is done, but run_agent children are stopped and
    // drained before the queue closes, so their terminal events are saved and
    // their writes reach the touched-file snapshot. Only then is any tool call
    // still in flight settled (`unfinishedToolResults`).
    const stoppingRunAgentHost = runAgentHost?.stop();
    runAgentHost = null;
    wake();
    finishPromise = (async () => {
      try {
        await stoppingRunAgentHost?.catch(() => undefined);
        if (aborted || streamError) {
          for (const result of toolCalls.settleAll(aborted))
            enqueue(envelope({ role: "tool", type: "tool_result", ...result }));
        }
        queueClosed = true;
        wake();
        await watcher?.stop().catch(() => undefined);
        resolveDoneOnce();
      } finally {
        queueClosed = true;
        wake();
        releaseSecretMask();
      }
    })();
    return finishPromise;
  }

  function failStream(
    error: Error,
    message = error.message,
    operationalFailureKind: ProviderOperationalFailureKind | null = null,
  ): void {
    if (streamDone) return;
    enqueueStreamFailure(error, message, operationalFailureKind);
    const interruptBarrier = activeRun?.interrupt().catch(() => undefined);
    if (interruptBarrier) {
      void interruptBarrier.finally(() => finishStream());
    } else {
      void finishStream();
    }
  }

  /**
   * Settle an abort that lands before the provider ever runs, and report whether
   * the turn is over.
   *
   * Only an intentional cancellation settles as an interruption. An operational
   * abort here leaves no provider output and no error of its own, so settling it
   * as an interruption used to be the only thing stopping the worker from
   * reading a turn that never ran as a finished one — it now keeps the error
   * terminal instead.
   */
  function settleAbortBeforeProviderRun(): boolean {
    if (!input.abortSignal.aborted && !aborted && !streamDone) return false;
    if (input.abortSignal.aborted && !aborted && !isIntentionalAgentTurnInterruption(input.abortSignal, false)) {
      const error = agentTurnAbortError(input.abortSignal);
      enqueueStreamFailure(error, error.message);
    } else if (input.abortSignal.aborted || aborted) {
      settlementTracker.interrupt();
    }
    return true;
  }

  function enqueueStreamFailure(
    error: Error,
    message: string,
    operationalFailureKind: ProviderOperationalFailureKind | null = null,
  ): void {
    streamError = streamError ?? error;
    settlementTracker.fail(operationalFailureKind);
    enqueue(
      envelope({
        role: "system",
        type: "error",
        content: turnFailureErrorPayload(message, error),
      }),
    );
    wake();
  }

  /**
   * Error payload for a row THIS loop persists, carrying the classified cause of
   * the error that produced it.
   *
   * The worker settles a failed turn with an attributed synthetic row only when
   * the loop persisted no error event of its own
   * (`queue/agent-turn-execution.ts`). Every error the loop reports therefore
   * suppresses that attributed row and becomes the sole record of the failure —
   * so the cause has to be attached here or it is lost. The classifier is the
   * worker's own, applied to the same error the message is built from.
   */
  function turnFailureErrorPayload(message: string, error: unknown): AgentEventPayload {
    const causeCode =
      customProxyRejectionCause(currentProviderAuthSource(), message, error) ??
      studioProviderBillingRefusal(currentProviderAuthSource(), message, studioBillingFacts()) ??
      classifyAgentTurnFailureError(error);
    // A refusal replaces the message rather than decorating it. `message` here
    // is whatever the throw site said — for a confinement refusal, internal
    // prose about host-authoritative verification that the public sanitizer
    // would flatten to "the generation failed". The refusal reason is the one
    // thing the designer can act on, so it becomes the message, in the bounded
    // copy the sanitizer admits.
    const refusalReason = findRouteRefusalReason(error);
    const publicMessage = refusalReason ? routeRefusalMessage(refusalReason) : message;
    return {
      type: "error",
      message: publicMessage,
      // A refusal is deterministic: the same selection meets the same closed
      // contract and is refused identically. Marking it recoverable would spend
      // the retry budget re-deriving an answer that cannot change.
      recoverable: refusalReason === null,
      ...(causeCode ? { cause_code: causeCode } : {}),
    };
  }

  /** What Studio's alert names when its own provider account refuses this turn for money. */
  function studioBillingFacts() {
    return { provider: rootProviderId, model: providerModel ?? input.model ?? null, session_id: input.sessionId };
  }

  /** Provider attribution requires a terminal error normalized from provider output. */
  function providerFailureProvenance(event: Extract<NormalizedEvent, { type: "session.error" }>): {
    provider?: AgentProviderId;
  } {
    if (event.providerOrigin !== true) return {};
    return { provider: rootProviderId };
  }

  function nextSeq(): number {
    return ++seq;
  }

  function envelope(args: {
    id?: string;
    role: AgentEventEnvelope["role"];
    type: AgentEventType;
    content: AgentEventPayload;
    parentId?: string | null;
    subagentId?: string | null;
  }): AgentEventEnvelope {
    return {
      id: args.id ?? randomUUID(),
      session_id: input.sessionId,
      seq: nextSeq(),
      role: args.role,
      message_type: args.type,
      content: args.content,
      parent_id: args.parentId ?? null,
      subagent_id: args.subagentId ?? null,
      created_at: new Date(),
    };
  }

  /**
   * Final per-turn usage.
   *
   * No deltas observed (e.g. Codex) → the SDK result usage IS the turn total.
   *
   * Claude streams per-message usage deltas, but on claude-agent-sdk 0.3.x the
   * same inference's usage is re-emitted (deduped at intake) AND the deltas
   * under-report output. So take the per-field MAX of the deduped delta sum and
   * the SDK result usage: the result rescues output, while the delta sum guards
   * against the SDK result UNDER-counting a long/runaway turn (prod 2026-05-27,
   * old SDK: 146 inferences billed ~$80, result reported $2.76). Trust the SDK
   * `total_cost_usd` only when the result was the basis of the merge — if any
   * delta field exceeded it, the SDK cost is for a smaller usage and would
   * undercount, so drop it and let the aggregator reprice the merged tokens.
   * Verified against the Anthropic dashboard 2026-06-14 (blindly summing the
   * duplicated deltas came to ~1.5x the billed cost).
   */
  function resolveFinalUsage(
    resultUsage: TokenUsage | undefined,
    resultCostUsd: number | undefined,
    model: string | undefined,
  ): TokenUsage & { model: string; costUsd?: number } & CumulativeUsageParts {
    const resolvedModel = model ?? providerModel ?? input.model ?? "unknown";
    return {
      model: resolvedModel,
      ...resolveUsage(usageAccumulator, resultUsage, resultCostUsd),
      ...(resultUsage
        ? { providerTotal: { ...resultUsage, ...(resultCostUsd !== undefined ? { costUsd: resultCostUsd } : {}) } }
        : {}),
      ...(usageAccumulator.sawUsageDelta ? { streamUsage: snapshotUsage(usageAccumulator) } : {}),
    };
  }

  function applyTerminalEventUsage(ev: TerminalNormalizedEvent): void {
    providerModel = ev.model ?? providerModel;
    if (ev.type === "session.completed" || ev.type === "session.budget_exceeded") {
      finalUsage = resolveFinalUsage(ev.usage, ev.costUsd, ev.model);
      return;
    }
    if (usageAccumulator.sawUsageDelta || ev.usage || ev.costUsd !== undefined) {
      finalUsage = resolveFinalUsage(ev.usage, ev.costUsd, ev.model);
    }
  }

  function applyTerminalEventState(ev: TerminalNormalizedEvent): void {
    clearAllMessageDeltaThrottles();
    applyTerminalEventUsage(ev);
    if (ev.type === "session.completed") return;
    if (ev.type === "session.budget_exceeded") {
      budgetPaused = true;
      return;
    }
    streamError =
      streamError ?? customProxyAuthRejection(currentProviderAuthSource(), ev.message) ?? new Error(ev.message);
  }

  function isPersonalProviderLimit(error: unknown): error is ProviderSubscriptionTurnError {
    return (
      currentProviderAuthSource() === "user_subscription" &&
      error instanceof ProviderSubscriptionTurnError &&
      error.code === ProviderSubscriptionErrorCode.ProviderLimit
    );
  }

  function terminalEventToEnvelopes(ev: TerminalNormalizedEvent): AgentEventEnvelope[] {
    if (ev.type !== "session.error") return [];
    const causeCode =
      customProxyRejectionCause(currentProviderAuthSource(), ev.message) ??
      studioProviderBillingRefusal(currentProviderAuthSource(), ev.message, studioBillingFacts()) ??
      ev.causeCode;
    return [
      envelope({
        role: "system",
        type: "error",
        content: {
          type: "error",
          message: ev.message,
          recoverable: ev.recoverable,
          ...providerFailureProvenance(ev),
          ...(causeCode ? { cause_code: causeCode } : {}),
        },
      }),
    ];
  }

  function normalizedToEnvelopes(ev: NormalizedEvent): AgentEventEnvelope[] {
    switch (ev.type) {
      case "session.started": {
        providerSessionId = ev.providerSessionId ?? providerSessionId;
        providerModel = ev.model ?? providerModel;
        const lifecycleProvider = input.provider?.id ?? "claude";
        const providerInit =
          input.includeProviderInitSummary && !providerInitSummaryAttached ? ev.providerInit : undefined;
        if (providerInit) providerInitSummaryAttached = true;
        if (providerAuthLifecyclePushed && !providerInit) return [];
        return [
          envelope({
            role: "system",
            type: "lifecycle",
            content: {
              type: "lifecycle",
              status: "running",
              // Observed, not predicted: this envelope is emitted after the
              // runtime was acquired, so it names where the turn is really
              // running rather than the class it was admitted for.
              ...runtimeProvenanceOnce(),
              ...(providerInit ? { [PROVIDER_INIT_SUMMARY_FIELD_NAMES.lifecycle]: providerInit } : {}),
              ...(currentProviderAuthSource() && (lifecycleProvider === "claude" || lifecycleProvider === "codex")
                ? {
                    [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.authSource]: currentProviderAuthSource(),
                    [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.provider]: lifecycleProvider,
                  }
                : {}),
            },
          }),
        ];
      }
      case "usage.delta": {
        // claude-agent-sdk 0.3.x re-emits the SAME inference's usage as the
        // assistant message streams; collapse consecutive duplicates so the sum
        // isn't inflated. The per-field max against the SDK result usage in
        // resolveFinalUsage covers the rare case of a wrongly-deduped distinct
        // inference.
        const u = ev.usage;
        const delta = appendUsageDelta(usageAccumulator, u, ev.costUsd, ev.usageDeltaId);
        if (!delta.accepted) return [];
        providerModel = ev.model ?? providerModel;
        const snapshot = snapshotUsage(usageAccumulator);
        try {
          const observation = input.onUsageDelta?.(
            {
              model: providerModel ?? input.model,
              inputTokens: snapshot.inputTokens ?? 0,
              outputTokens: snapshot.outputTokens ?? 0,
              cacheReadInputTokens: snapshot.cacheReadInputTokens ?? 0,
              cacheCreationInputTokens: snapshot.cacheCreationInputTokens ?? 0,
            },
            usageObservationAbortController.signal,
          );
          pendingUsageObservation = observation
            ? Promise.resolve(observation).catch((error) => {
                log.warn("usage observation failed", { session_id: input.sessionId, error: String(error) });
              })
            : null;
        } catch {
          // `onUsageDelta` is an opaque consumer callback (cost guardrail). A
          // throw inside it must not abort the turn it is only observing.
        }
        return [];
      }
      case CONTEXT_OBSERVED_EVENT:
        // The latest request is the current context: a provider that compacts
        // natively mid-turn shrinks it, so the last observation wins, not the max.
        observedContextTokens = ev.contextTokens;
        return [];
      case PROVIDER_USAGE_WINDOWS_EVENT:
        // Only a personal subscription turn carries a recorder: Studio credits
        // and custom proxies have no account whose limits the user watches.
        if (providerAuth?.source === "user_subscription") providerAuth.recordUsageWindows?.(ev.windows);
        return [];
      case AGENT_MESSAGE_DELTA_EVENT: {
        // Subagent text belongs in the durable activity group until transient
        // deltas have an explicit child-attribution UI contract.
        if (ev.subagentId) return [];
        const current = messageDeltaThrottle.get(ev.messageId) ?? {
          state: {
            pendingText: "",
            lastFlushedAtMs: null,
          },
          timer: null,
        };
        messageDeltaThrottle.set(ev.messageId, current);
        const result = accumulateMessageDelta(current.state, ev.textDelta, performance.now());
        current.state = result.state;
        if (result.flushedText) {
          if (current.timer !== null) {
            clearTimeout(current.timer);
            current.timer = null;
          }
          publishMessageDelta(ev.messageId, result.flushedText);
        } else if (result.nextFlushInMs !== null) {
          scheduleMessageDeltaFlush(ev.messageId, current, result.nextFlushInMs);
        }
        return [];
      }
      case "session.completed":
      case "session.budget_exceeded":
        applyTerminalEventState(ev);
        return terminalEventToEnvelopes(ev);
      case "session.status":
        // Provider status events are diagnostic/recovery progress only. Any
        // terminal-looking provider status would still precede worker-owned
        // sandbox pull and settlement, so it must not reach the transcript.
        if (ev.status !== "running") return [];
        return [
          envelope({
            role: "system",
            type: "lifecycle",
            content: {
              type: "lifecycle",
              status: ev.status,
              ...(ev.event ? { event: ev.event } : {}),
            },
          }),
        ];
      case "provider.notice":
        providerModel = ev.model ?? providerModel;
        resetIdleTimer();
        log.warn("provider notice", {
          session_id: input.sessionId,
          provider: ev.provider,
          model: providerModel ?? input.model,
          subagent_id: ev.subagentId,
          message: ev.message,
        });
        return [];
      case "progress":
        resetIdleTimer();
        return [];
      case "session.error":
        applyTerminalEventState(ev);
        return terminalEventToEnvelopes(ev);
      case "message":
        if (ev.messageId) clearMessageDeltaThrottle(ev.messageId);
        return [
          envelope({
            role: ev.role,
            type: "message",
            content: {
              type: "message",
              role: ev.role,
              text: ev.text,
              messageId: ev.messageId,
              subagentId: ev.subagentId,
              model: ev.model ?? (ev.role === "assistant" ? (providerModel ?? input.model) : undefined),
            },
            subagentId: ev.subagentId,
          }),
        ];
      case "thinking":
        return [
          envelope({
            role: "assistant",
            type: "thinking",
            content: { type: "thinking", text: ev.text, subagentId: ev.subagentId },
            subagentId: ev.subagentId,
          }),
        ];
      case "tool_use": {
        const callKey = toolCallKey(ev.subagentId, ev.toolUseId);
        if (isQuestionToolName(ev.toolName)) questionToolUseIds.add(callKey);
        const env = envelope({
          role: "assistant",
          type: "tool_use",
          content: {
            type: "tool_use",
            toolName: ev.toolName,
            toolUseId: ev.toolUseId,
            // Elide multi-MB inline payloads (e.g. a base64-inlined Write) so the
            // persisted + broadcast transcript stays small — see transcript-media.ts.
            input: truncateLargeToolInput(ev.input),
            subagentId: ev.subagentId,
          },
          subagentId: ev.subagentId,
        });
        toolCalls.opened(callKey, { toolUseId: ev.toolUseId, subagentId: ev.subagentId ?? null }, env.id);
        const workspaceMutation = turnWriteToolMutationFromToolUse(ev.toolName, ev.input);
        if (workspaceMutation) workspaceMutationByToolUseId.set(callKey, workspaceMutation);
        return [env];
      }
      case "tool_result": {
        const callKey = toolCallKey(ev.subagentId, ev.toolUseId);
        toolCalls.closed(callKey);
        toolCalls.dropSubagent(ev.toolUseId);
        const mutation = workspaceMutationByToolUseId.get(callKey);
        workspaceMutationByToolUseId.delete(callKey);
        let ownWrite: FileWritePayload | null = null;
        if (!ev.isError && mutation) {
          const fromResult = workspaceWriteShasFromToolResult(ev.output);
          const projectPath = touchedFileTracker.observe({
            path: mutation.path,
            deleted: false,
            writtenSha256: [fromResult.writtenSha256 ?? mutation.writtenSha256],
            replacedSha256: [fromResult.replacedSha256],
          });
          ownWrite = ownWriteFileEvent({
            projectPath,
            mutation,
            resultWrittenSize: fromResult.writtenSize,
            watcherCoversWorkspace: input.watchWorkspace !== false,
            subagentId: ev.subagentId,
            isolatedWorkspace: ev.isolatedWorkspace,
          });
        }
        const toolResultEnvelope = envelope({
          role: "tool",
          type: "tool_result",
          content: {
            type: "tool_result",
            toolUseId: ev.toolUseId,
            // Strip inline base64 screenshots (browser MCP tools) so the
            // persisted + broadcast transcript stays small — see transcript-media.ts.
            output: elideInlineImageData(ev.output),
            isError: ev.isError,
            subagentId: ev.subagentId,
          },
          parentId: toolCalls.rowOf(callKey),
          subagentId: ev.subagentId,
        });
        return ownWrite ? [toolResultEnvelope, ...normalizedToEnvelopes(ownWrite)] : [toolResultEnvelope];
      }
      case "file_write":
        return [
          envelope({
            role: "system",
            type: "file_write",
            content: ev,
            subagentId: ev.subagentId,
          }),
        ];
      case "subagent.started":
        subagentTypeById.set(ev.subagentId, ev.agentType);
        return [
          envelope({
            role: "system",
            type: "sub_agent",
            content: {
              type: "sub_agent",
              kind: "started",
              agentName: ev.agentName,
              subagentId: ev.subagentId,
              ...(ev.model ? { model: ev.model } : {}),
              ...(ev.executionProvider ? { executionProvider: ev.executionProvider } : {}),
              ...(ev.executionModel ? { executionModel: ev.executionModel } : {}),
            },
            subagentId: ev.subagentId,
          }),
        ];
      case "subagent.completed": {
        toolCalls.dropSubagent(ev.subagentId);
        if (ev.toolUseId) toolCalls.dropSubagent(ev.toolUseId);
        const agentType = subagentTypeById.get(ev.subagentId);
        subagentTypeById.delete(ev.subagentId);
        const completedEnvelope = envelope({
          role: "system",
          type: "sub_agent",
          content: {
            type: "sub_agent",
            kind: "completed",
            agentName: ev.agentName,
            subagentId: ev.subagentId,
            ...(ev.model ? { model: ev.model } : {}),
            ...(ev.executionProvider ? { executionProvider: ev.executionProvider } : {}),
            ...(ev.executionModel ? { executionModel: ev.executionModel } : {}),
          },
          subagentId: ev.subagentId,
        });
        // Anti-fabrication: the organizer reported done but executed zero tools, so it
        // could not have touched a single file. Emit an honest notice the user cannot
        // miss, so a fabricated "organized N files" narrative is corrected by ground truth.
        if (agentType === FILE_ORGANIZER_AGENT_TYPE && ev.toolUses === 0) {
          return [
            completedEnvelope,
            // Deliberately top-level (no subagentId) so the notice is not collapsed
            // inside the file-organizer's sub-transcript — the user must see it.
            envelope({
              role: "system",
              type: "error",
              content: { type: "error", message: FILE_ORGANIZER_NOOP_MESSAGE, recoverable: true },
            }),
          ];
        }
        return [completedEnvelope];
      }
      case "subagent.errored":
        if (ev.lostWithEarlierRun && !input.continuesDroppedRun) {
          // The model gets the provider's own report and can start the work
          // again; a row here would repeat the earlier turn's loss as a new,
          // nameless failure. The task's description stays out of the log.
          log.info("background work lost with an earlier turn", {
            session_id: input.sessionId,
            subagent_id: ev.subagentId,
          });
          return [];
        }
        if (ev.toolUseId) toolCalls.dropSubagent(ev.toolUseId);
        subagentTypeById.delete(ev.subagentId);
        return [
          // A failed or stopped sub-agent's calls in flight get a terminal result, not silence.
          ...toolCalls
            .settleSubagent(ev.subagentId, ev.message)
            .map((result) => envelope({ role: "tool", type: "tool_result", ...result })),
          envelope({
            role: "system",
            type: "sub_agent",
            content: {
              type: "sub_agent",
              kind: "errored",
              agentName: ev.agentName,
              subagentId: ev.subagentId,
              // The provider's own account of why the child stopped. Without
              // this the transcript shows only "<id> errored": the cause is
              // computed at the mapper boundary and would die here.
              ...(ev.message ? { failureCause: ev.message } : {}),
              ...(ev.model ? { model: ev.model } : {}),
              ...(ev.executionProvider ? { executionProvider: ev.executionProvider } : {}),
              ...(ev.executionModel ? { executionModel: ev.executionModel } : {}),
            },
            subagentId: ev.subagentId,
          }),
        ];
      case "model_fallback":
        return [
          envelope({
            role: "system",
            type: "model_fallback",
            content: {
              type: "model_fallback",
              trigger: ev.trigger,
              direction: ev.direction,
              originalModel: ev.originalModel,
              fallbackModel: ev.fallbackModel,
              category: ev.category,
              explanation: ev.explanation,
            },
            subagentId: ev.subagentId,
          }),
        ];
      case "tool_summary":
        return [
          envelope({
            role: "system",
            type: "tool_summary",
            content: { type: "tool_summary", summary: ev.summary, precedingToolUseIds: ev.precedingToolUseIds },
          }),
        ];
    }
  }

  // One child runner per turn, shared by Fusion and `run_agent`; shared-tree writes join this turn's manifest.
  const turnAgentCallRunner = lazyTurnAgentCallRunner(input, {
    onEvent: (event) => normalizedToEnvelopes(event).forEach(pushEnvelope),
    onSharedWorkspaceWrite: (path) => touchedFileTracker.observe({ path, deleted: false }),
  });

  // A settled Fusion panel the parent has not received yet (#2181).
  let undeliveredFusionPanel: SettledFusionPanel | null = null;
  // Proposals an earlier turn saved; a human brief runs no Fusion and gets none.
  const savedFusionPanel = input.executionProfile === "human_briefing" ? null : (input.pendingFusionSynthesis ?? null);

  /**
   * The turn is ending before its parent received a settled panel: a budget
   * pause (the children's own spend trips it), a Stop, or a failure in that
   * window. The children are paid and done, so their proposals become this
   * turn's reply for the chat's next parent run to combine, instead of being
   * dropped (`agent-call/fusion-pending-synthesis.ts`).
   */
  function keepUndeliveredFusionPanel(): void {
    const reply = pendingFusionSynthesisReply(undeliveredFusionPanel);
    undeliveredFusionPanel = null;
    if (!reply) return;
    pushEnvelope(
      envelope({ role: "assistant", type: "message", content: { type: "message", role: "assistant", ...reply } }),
    );
  }

  let fusionPanelsReachedModel = false;
  /**
   * The parent model answered, so it has read the settled and saved panels.
   * Until then a launch that fails (a provider limit, an auth refusal, a
   * spawn failure, a Stop) keeps them: a launch handle is not a read prompt.
   */
  async function fusionPanelsReachedParentModel(): Promise<void> {
    if (fusionPanelsReachedModel) return;
    fusionPanelsReachedModel = true;
    undeliveredFusionPanel = null;
    if (!savedFusionPanel) return;
    await input.onSavedFusionPanelDelivered?.().catch((error: unknown) => {
      // The panel stays saved, so a later parent run combines it again: a repeat, never a loss.
      log.warn("saved Agent Fusion panel could not be cleared after delivery", {
        sessionId: input.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  function resolveRootPromptAfterAgentFusion(rootProvider: AgentProvider): Promise<AgentFusionTurnPlan> {
    return runAgentFusionPanel({
      prompt: input.prompt,
      executionProfile: input.executionProfile,
      sessionId: input.sessionId,
      turnMessageId: input.turnMessageId,
      reportsChildUsage: Boolean(
        input.onAgentCallUsage || input.onAgentCallUsageDelta || input.onAgentCallUnreportedUsage,
      ),
      reasoningEffort: input.reasoningEffort,
      runner: () => turnAgentCallRunner(rootProvider),
    });
  }

  watcher =
    input.watchWorkspace === false
      ? null
      : (input.watcherFactory ?? watchWorkspace)(input.hostWorkspaceRoot ?? input.cwd, emitFileWrite);
  unregisterExternalEvents =
    input.externalEventRegistry?.register(
      input.sessionId,
      (external) => {
        const env = envelope({
          id: external.id,
          role: external.role,
          type: external.type,
          content: external.content,
          parentId: external.parentId,
          subagentId: external.subagentId,
        });
        pushEnvelope(env);
        return env;
      },
      (external) =>
        envelope({
          id: external.id,
          role: external.role,
          type: external.type,
          content: external.content,
          parentId: external.parentId,
          subagentId: external.subagentId,
        }),
      (envelopes) => {
        for (const env of envelopes) pushEnvelope(env);
      },
    ) ?? null;

  const doneResolvers: {
    resolve: (v: Awaited<RunAgentTurnResult["done"]>) => void;
  } = { resolve: () => undefined };
  const donePromise: RunAgentTurnResult["done"] = new Promise((resolve) => {
    doneResolvers.resolve = resolve;
  });

  // SDK side runs concurrently with the watcher. We do NOT await it here —
  // the consumer drains via the generator below.
  void (async () => {
    const pendingTerminalEvents: TerminalNormalizedEvent[] = [];
    try {
      assertNativeVideoStudioRuntimeAvailable({
        hasVideoContext: Boolean(input.promptVideoContext),
        allowedTools: input.allowedTools ?? DEFAULT_ALLOWED_TOOLS,
        hasVideoStudioServer: Boolean(input.mcpServers?.[VIDEO_STUDIO_MCP_SERVER]),
        sandboxed: Boolean(input.sandbox),
        hasVideoStudioBrokerToken: Boolean(input.sandboxProxyToken ?? input.sandboxProxyTokens?.videoStudio),
      });
      const provider = input.provider ?? new ClaudeProvider(input.queryFn as unknown as ClaudeQueryFn | undefined);
      const providerType = input.provider?.id ?? "claude";
      const isResumedProviderSession = providerSessionId !== null;
      // Before any agent of this turn (Fusion children included) runs git.
      await sanitizeProjectGitConfig({ sandbox: input.sandbox ?? null, filesystemPolicy });
      const fusionPlan = await resolveRootPromptAfterAgentFusion(provider);
      undeliveredFusionPanel = fusionPlan.settled;
      const prompt = fusionPlan.prompt;
      if (settleAbortBeforeProviderRun()) return;
      // Children derive their own policy from the auth-free `input.filesystemPolicy`, never the root's credential.
      if (input.runAgentHost && input.turnMessageId) {
        const turn = { sessionId: input.sessionId, turnMessageId: input.turnMessageId, turnSignal: input.abortSignal };
        runAgentHost = registerRunAgentTurnHost(input.runAgentHost, {
          ...turn,
          runner: turnAgentCallRunner(provider),
          // A child's final answer appears in the chat as its own reply, under its model and logo.
          onChildReply: (reply) =>
            pushEnvelope(
              envelope({
                role: "assistant",
                type: "message",
                content: {
                  type: "message",
                  role: "assistant",
                  text: reply.text,
                  ...(reply.model ? { model: reply.model } : {}),
                  runAgentReply: { occurrenceId: reply.occurrenceId, provider: reply.provider },
                },
              }),
            ),
        });
      }
      const preparedProviderExecution = await input.prepareProviderExecution?.();
      providerAuth = preparedProviderExecution?.providerAuth ?? providerAuth;
      scriptedTurn = preparedProviderExecution?.scriptedTurn ?? scriptedTurn;
      cursorFakeBroker = preparedProviderExecution?.cursorFakeBroker ?? cursorFakeBroker;
      filesystemPolicy = preparedProviderExecution?.filesystemPolicy ?? filesystemPolicy;
      providerProcessGeneration = preparedProviderExecution?.providerProcessGeneration ?? providerProcessGeneration;
      if (settleAbortBeforeProviderRun()) return;
      // Every sandboxed adapter rebuilds its MCP config with the delivery it
      // really uses (Codex also withholds an installed server with no approved
      // tool), so this is the set the provider process receives in a sandbox.
      // Built after preparation, from the same policy as the prompt's `$TMPDIR` line and the
      // provider's `$TMPDIR`, so the image tools read the folder the agent is told to use.
      const turnMcpServers = withImagegenTemporaryRoot(input.mcpServers, filesystemPolicy?.temporaryRoot);
      const sandboxMcpOpts = {
        cwd: input.cwd,
        proxyToken: input.sandboxProxyToken,
        proxyTokens: input.sandboxProxyTokens,
        proxyBaseUrl: loadConfigSafe().sandboxProxyPublicBaseUrl,
      };
      const sandboxMcp = input.sandbox
        ? providerType === "codex"
          ? codexSandboxMcpDelivery(turnMcpServers, sandboxMcpOpts, input.allowedTools ?? [])
          : inSandboxMcpDelivery(turnMcpServers, sandboxMcpOpts)
        : null;
      const cursorMcpDelivery =
        providerType === "cursor"
          ? resolveCursorStudioMcpDelivery(Boolean(input.sandbox), sandboxMcp?.mcpServers ?? {}, {
              requestedServers: Object.keys(input.mcpServers ?? {}),
              sandboxDropped: sandboxMcp?.dropped ?? [],
              disallowedTools: input.disallowedTools,
            })
          : null;
      // A Studio capability this Cursor turn will not have must leave a record
      // before the provider runs. Server names and typed reasons only, never an
      // env value, so the line is safe to log.
      if (cursorMcpDelivery && cursorMcpDelivery.unsupported.length > 0) {
        log.warn("Cursor turn omits Studio MCP servers", {
          session_id: input.sessionId,
          sandboxed: Boolean(input.sandbox),
          delivered: cursorMcpDelivery.available ? Object.keys(cursorMcpDelivery.mcpServers).join(",") : "",
          unsupported: formatCursorMcpUnsupported(cursorMcpDelivery.unsupported),
        });
      }
      const providerMcpServers =
        cursorMcpDelivery === null
          ? (turnMcpServers ?? {})
          : cursorMcpDelivery.available
            ? cursorMcpDelivery.mcpServers
            : {};
      // What the agent may be told it has: never a server the runtime dropped.
      const mountedMcpServerKeys =
        input.executionProfile === "human_briefing"
          ? []
          : deliverableMcpServerKeys(
              providerType,
              cursorMcpDelivery === null ? (sandboxMcp?.mcpServers ?? providerMcpServers) : providerMcpServers,
            );
      // Escalate the synthesizer to at least its panel's tier — this turn's and
      // any saved one it combines. Skipped on a personal subscription: the model
      // the user picked is what their own account gets charged for, so Studio
      // must not silently upgrade it.
      const upgradeOver = (panel: AgentFusionTurnPlan["panel"]): FusionSynthesizerUpgrade | null =>
        currentProviderAuthSource() === "user_subscription"
          ? null
          : resolveFusionSynthesizerUpgrade({
              provider: providerType,
              model: input.model,
              reasoningEffort: input.reasoningEffort,
              panel,
            });
      let synthesizerUpgrade = upgradeOver([...fusionPlan.panel, ...(savedFusionPanel?.panel ?? [])]);
      // The door judged this turn's own panel; no door saw a saved one. When the
      // team allowlist does not permit the model it asks for, the parent stays on
      // what the door admitted — refusing would refuse every later turn of the
      // chat, since the panel stays saved until a parent combines it.
      if (
        savedFusionPanel &&
        !isFusionSynthesizerUpgradeAllowed(savedFusionPanel.teamModelAllowlist, synthesizerUpgrade)
      ) {
        log.warn(
          "saved Fusion panel's synthesizer upgrade is outside the team allowlist; combining on the admitted parent",
          {
            sessionId: input.sessionId,
            refused: synthesizerUpgrade?.model,
          },
        );
        synthesizerUpgrade = upgradeOver(fusionPlan.panel);
      }
      const turnModel = synthesizerUpgrade?.model ?? input.model;
      // The synthesizer's escalation is a DERIVED tier — it comes from the
      // panel's tier, not from the person's pick — so the trial's policy caps
      // it on the model the turn runs at, like any other derived tier.
      const turnReasoningEffort = fitDerivedEffortToTrial(
        input.trialModelPolicy ?? null,
        turnModel ?? DEFAULT_MODEL_BY_PROVIDER[providerType],
        synthesizerUpgrade?.reasoningEffort ?? input.reasoningEffort,
      );
      if (synthesizerUpgrade) {
        providerModel = turnModel ?? providerModel;
        log.info("fusion synthesizer escalated to panel tier", {
          sessionId: input.sessionId,
          from: synthesizerUpgrade.previousModel,
          to: synthesizerUpgrade.model,
        });
      }
      const renderPrompt = (resumedProviderSession: boolean, promptText = prompt) =>
        buildWorkspacePrompt(providerType, input.cwd, promptText, input.skills, input.promptAttachments ?? [], {
          chatContextRoot: input.chatContextRoot,
          // The same policy the provider's `$TMPDIR` comes from (`provider.run` below).
          temporaryRoot: filesystemPolicy?.temporaryRoot,
          hostWorkspaceRoot: input.hostWorkspaceRoot,
          workspaceHasGitRepository: input.workspaceHasGitRepository,
          workspacePromptContext: input.workspacePromptContext,
          userProfileContext: input.userProfileContext,
          resumedProviderSession,
          useCliSkillHandbooks: Boolean(input.sandbox),
          allowedTools: input.allowedTools ?? DEFAULT_ALLOWED_TOOLS,
          mcpServerKeys: mountedMcpServerKeys,
          runtimeCapabilityPrompt: input.runtimeCapabilityPrompt,
          connectedAgentTools: input.connectedAgentTools,
          mentionedApps: input.mentionedApps,
          connectedToolAccessWithoutMcp: { [GITHUB_AGENT_TOOL_SLUG]: githubAccessWithoutMcp(input.gitCredential) },
          githubAccessRule: githubAccessRule(input.gitCredential),
          githubAttributionRule: githubAttributionRule(input.gitCredential),
          keychainPrompt: input.keychain?.prompt,
          savedSkillCatalogStatus: input.savedSkillCatalogStatus,
          runtimeBackendKind: input.runtimeBackendKind,
          includeRuntimeCapabilityPromptOnResume: input.includeRuntimeCapabilityPromptOnResume,
          ...(cursorMcpDelivery ? { browserToolAvailable: cursorMcpDelivery.browserAvailable } : {}),
          videoContext: input.promptVideoContext ?? null,
          artifactContext: input.promptArtifactContext ?? null,
          modelDisplayName:
            providerType === "cursor"
              ? cursorCliModel(turnModel)
              : (turnModel ?? DEFAULT_MODEL_BY_PROVIDER[providerType]),
        });
      // A saved panel follows the prompt in both lanes; a resumed dropped run already received it.
      const freshPrompt = async (): Promise<string> =>
        withPendingFusionSynthesis(
          savedFusionPanel?.prompt,
          input.loadFreshProviderPrompt ? await input.loadFreshProviderPrompt(prompt) : prompt,
        );
      const providerPrompt = isResumedProviderSession
        ? input.continuesDroppedRun
          ? prompt
          : withPendingFusionSynthesis(savedFusionPanel?.prompt, prompt)
        : await freshPrompt();
      const loadResumeFallbackPrompt =
        isResumedProviderSession && (input.sandbox || providerType === "cursor")
          ? async () => renderPrompt(false, await freshPrompt())
          : undefined;
      if (settleAbortBeforeProviderRun()) return;
      await input.onProviderRunLaunching?.().catch((error: unknown) => {
        throw new ProviderRunRecordError(error);
      });
      // A Stop during the record write still stops before launch; the record of a stopped turn is harmless.
      if (settleAbortBeforeProviderRun()) return;
      providerRunStartedAt = Date.now();
      if (currentProviderAuthSource() && (providerType === "claude" || providerType === "codex")) {
        providerAuthLifecyclePushed = true;
        pushEnvelope(
          envelope({
            role: "system",
            type: "lifecycle",
            content: {
              type: "lifecycle",
              status: "running",
              // This envelope SUPPRESSES `session.started` (`providerAuthLifecyclePushed`
              // is read there), so on a personal-auth Claude/Codex turn without a
              // provider-init summary it is the ONLY running lifecycle the turn
              // emits. Omitting the runtime here would leave exactly those turns —
              // resumed and continued ones — with no runtime provenance at all,
              // while every other turn had it.
              ...runtimeProvenanceOnce(),
              [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.authSource]: currentProviderAuthSource(),
              [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.provider]: providerType,
            },
          }),
        );
      }
      const run = provider.run({
        executionProfile: input.executionProfile ?? "task_execution",
        cwd: input.cwd,
        chatContextRoot: input.chatContextRoot,
        prompt: renderPrompt(isResumedProviderSession, providerPrompt),
        // When resuming, the prompt above is the minimal "continue" variant. If the
        // provider's resume misses and it self-heals onto a fresh thread, that
        // variant references context the fresh thread lacks — hand it the full
        // standalone prompt to fall back to (see ProviderRunOpts.loadResumeFallbackPrompt).
        // Isolated adapters and Cursor's host/sidecar transports perform this
        // self-heal. The loader stays lazy, so a healthy native resume never pays
        // for the extra skill-file-reading prompt build.
        loadResumeFallbackPrompt,
        providerSessionId,
        abortSignal: input.abortSignal,
        model: turnModel,
        reasoningEffort: turnReasoningEffort,
        maxBudgetUsd: input.maxBudgetUsd,
        allowedTools:
          input.executionProfile === "human_briefing" ? [] : [...(input.allowedTools ?? DEFAULT_ALLOWED_TOOLS)],
        disallowedTools: input.disallowedTools,
        mcpServers: input.executionProfile === "human_briefing" ? {} : providerMcpServers,
        settingSources: input.executionProfile === "human_briefing" ? [] : (input.settingSources ?? ["project"]),
        // The brief has no tools at all (see the Claude adapter), so plan mode guarded nothing; it only
        // told the model to write a plan file, and the brief came back as prose about a plan.
        permissionMode:
          input.executionProfile === "human_briefing" ? "default" : (input.permissionMode ?? "acceptEdits"),
        sandboxMode: input.executionProfile === "human_briefing" ? "read-only" : undefined,
        skills: input.executionProfile === "human_briefing" ? undefined : input.skills,
        // Provider-native named agents run inside the root CLI on its
        // credential, so on a personal turn they use the user's own plan, like
        // Claude Code on their desktop. Their usage is part of the root turn's
        // usage and inherits its funding source (no Studio charge).
        agents: input.executionProfile === "human_briefing" ? undefined : input.agents,
        sandbox: input.sandbox ?? null,
        sandboxProxyToken: input.sandboxProxyToken,
        sandboxProxyTokens: input.sandboxProxyTokens,
        timingMarks: input.timingMarks,
        providerAuth,
        scriptedTurn,
        cursorFakeBroker,
        filesystemPolicy,
        gitCredential: input.gitCredential,
        keychainEnv: input.keychain?.env,
        providerProcessGeneration,
        onCliDiagnostic: input.onCliDiagnostic,
      });
      activeRun = run;
      // AFTER `provider.run` returned, not before. Some adapters refuse
      // synchronously — `CursorProvider.run` throws
      // AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE on the sidecar path — and
      // announcing the hand-off first would claim the provider got a request it
      // never saw, the same over-claim the `running` envelope makes on the
      // personal-auth path. A live run handle is the earliest honest proof.
      input.onProviderExecutionStarted?.({ provider: providerType, model: turnModel ?? null });
      resetIdleTimer();

      const interruptRun = () => {
        if (providerErrorShutdownInProgress) return;
        const namedAbortError =
          input.abortSignal.reason instanceof ProviderSubscriptionTurnError ? input.abortSignal.reason : null;
        const intentionalInterruption = isIntentionalAgentTurnInterruption(input.abortSignal, false);
        usageObservationAbortController.abort();
        if (namedAbortError && !streamError) {
          clearAllMessageDeltaThrottles();
          streamError = namedAbortError;
          settlementTracker.failWithError(namedAbortError);
        }
        if (!aborted && namedAbortError === null && intentionalInterruption) {
          aborted = true;
          settlementTracker.interrupt();
          clearAllMessageDeltaThrottles();
        }
        void run.interrupt().catch(() => undefined);
      };
      if (input.abortSignal.aborted) interruptRun();
      else input.abortSignal.addEventListener("abort", interruptRun, { once: true });

      // A terminal event is only authoritative once the provider iterator also
      // closes. Otherwise a hung stream could publish idle and later time out.
      try {
        for await (const rawEvent of run.events) {
          if (providerAuth?.source === "user_subscription" && rawEvent.type === "session.error") {
            streamError = providerSubscriptionStreamError(streamError, rawEvent);
          }
          const ev = studioBillingSubagentEvent(
            await sanitizePersonalProviderEvent(rawEvent, providerAuth),
            currentProviderAuthSource(),
            studioBillingFacts(),
          );
          if (aborted || streamDone) break;
          if (isParentModelOutput(ev)) await fusionPanelsReachedParentModel();
          if (isNextTurnQuestionToolResult(ev, questionToolUseIds)) nextTurnQuestionObserved = true;
          if (ev.type === "file_write") {
            touchedFileTracker.observe({ path: ev.path, deleted: Boolean(ev.deletedAt) });
          }
          const isTerminalEvent =
            ev.type === "session.completed" || ev.type === "session.error" || ev.type === "session.budget_exceeded";
          if (
            !firstAssistantRecorded &&
            providerRunStartedAt !== null &&
            ((ev.type === "message" && ev.role === "assistant") || ev.type === AGENT_MESSAGE_DELTA_EVENT)
          ) {
            firstAssistantRecorded = true;
            try {
              input.timingMarks?.mark(
                TURN_TIMING_FIELD_NAMES.firstAssistantMs,
                Math.max(0, Date.now() - providerRunStartedAt),
              );
            } catch (error) {
              log.warn("first-assistant timing mark failed", { session_id: input.sessionId, error: String(error) });
            }
          }
          if (
            providerRunStartedAt !== null &&
            ((ev.type === "message" && ev.role === "assistant") || ev.type === AGENT_MESSAGE_DELTA_EVENT)
          ) {
            try {
              input.timingMarks?.mark(
                TURN_TIMING_FIELD_NAMES.lastAssistantMs,
                Math.max(0, Date.now() - providerRunStartedAt),
              );
            } catch (error) {
              log.warn("last-assistant timing mark failed", { session_id: input.sessionId, error: String(error) });
            }
          }
          if (isTerminalEvent) {
            terminalEventProvisional = true;
            clearIdleTimer();
            // Usage remains billable even when the iterator later hangs and the
            // terminal product/safety state is rejected as non-authoritative.
            applyTerminalEventUsage(ev);
            pendingTerminalEvents.push(ev);
            if (
              shouldCloseProviderAfterNextTurnQuestion({
                sandboxed: Boolean(input.sandbox),
                nextTurnQuestionObserved,
                terminalType: ev.type,
              })
            ) {
              await activeRun.interrupt().catch(() => undefined);
            }
          } else {
            settlementTracker.observeProviderEvent(ev);
            for (const env of normalizedToEnvelopes(ev)) {
              pushEnvelope(env);
            }
            if (pendingUsageObservation) {
              const observation = pendingUsageObservation;
              pendingUsageObservation = null;
              if (usageObservationAbortController.signal.aborted) {
                continue;
              }
              let releaseObservationWait: (() => void) | null = null;
              const observationAborted = new Promise<void>((resolve) => {
                releaseObservationWait = () => resolve();
                usageObservationAbortController.signal.addEventListener("abort", releaseObservationWait, {
                  once: true,
                });
              });
              await Promise.race([observation, observationAborted]);
              if (releaseObservationWait) {
                usageObservationAbortController.signal.removeEventListener("abort", releaseObservationWait);
              }
            }
          }
          if (aborted || streamDone) break;
        }
      } catch (error) {
        throw currentProviderAuthSource() === "user_subscription"
          ? sanitizePersonalProviderError(error, rootProviderId)
          : redactCustomProxyError(error, providerAuth);
      }
      if (!streamDone && !aborted) {
        const operationalAbortError =
          input.abortSignal.aborted &&
          !isIntentionalAgentTurnInterruption(input.abortSignal, false) &&
          input.abortSignal.reason instanceof Error
            ? input.abortSignal.reason
            : null;
        if (operationalAbortError && streamError === null && pendingTerminalEvents.length === 0) {
          enqueueStreamFailure(operationalAbortError, operationalAbortError.message);
        } else {
          const terminalEvent = pendingTerminalEvents.at(-1);
          if (terminalEvent) {
            applyTerminalEventState(terminalEvent);
            settlementTracker.observeProviderEvent(terminalEvent);
            for (const env of terminalEventToEnvelopes(terminalEvent)) {
              pushEnvelope(env);
            }
          }
        }
      }
    } catch (err) {
      if (streamDone) return;
      const originalError = err instanceof Error ? err : new Error(String(err));
      const caughtError =
        currentProviderAuthSource() === "user_subscription"
          ? sanitizePersonalProviderError(originalError, rootProviderId)
          : redactCustomProxyError(originalError, providerAuth);
      providerErrorShutdownInProgress = true;
      try {
        await activeRun?.interrupt().catch(() => undefined);
      } finally {
        providerErrorShutdownInProgress = false;
      }
      const namedAbortError =
        input.abortSignal.reason instanceof ProviderSubscriptionTurnError ? input.abortSignal.reason : null;
      const intentionalInterruption = isIntentionalAgentTurnInterruption(input.abortSignal, false);
      // An abort normally settles as an interruption. A typed indeterminate
      // private filesystem mutation is different: its runtime may still change
      // after cancellation, so preserve it for worker-owned fencing.
      if (
        input.abortSignal.aborted &&
        intentionalInterruption &&
        !namedAbortError &&
        !isPrivateFsOperationIndeterminateError(caughtError)
      ) {
        aborted = true;
        streamError = null;
        settlementTracker.interrupt();
      } else {
        // Some provider test seams and adapters signal their own interrupt
        // listener while acknowledging shutdown. That internal acknowledgement
        // must not overwrite the provider error that initiated cleanup.
        aborted = false;
        streamError =
          namedAbortError ??
          (streamError instanceof ProviderSubscriptionTurnError ? streamError : null) ??
          customProxyRejectionAfterThrow(
            currentProviderAuthSource(),
            pendingTerminalEvents.flatMap((event) => (event.type === "session.error" ? [event.message] : [])),
            caughtError.message,
          ) ??
          caughtError;
        settlementTracker.failWithError(streamError);
      }
      // Surface an explanation even when the SDK throws before emitting a
      // result. The worker owns the lifecycle settlement after sandbox pull.
      const pendingProviderError = pendingTerminalEvents.findLast(
        (event): event is Extract<TerminalNormalizedEvent, { type: "session.error" }> => event.type === "session.error",
      );
      if (!aborted && pendingProviderError) {
        settlementTracker.observeProviderEvent(pendingProviderError);
        for (const env of terminalEventToEnvelopes(pendingProviderError)) pushEnvelope(env);
      } else if (!aborted && !isPersonalProviderLimit(streamError)) {
        const payload = turnFailureErrorPayload(streamError?.message ?? "Agent provider failed", streamError);
        pushEnvelope({
          id: randomUUID(),
          session_id: input.sessionId,
          seq: nextSeq(),
          role: "system",
          message_type: "error",
          content: payload,
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        });
      }
    } finally {
      keepUndeliveredFusionPanel();
      await finishStream();
    }
  })();

  async function* events(): AsyncGenerator<AgentEventEnvelope, void, void> {
    try {
      while (true) {
        while (queue.length > 0) {
          yield queue.shift() as AgentEventEnvelope;
        }
        if (queueClosed) return;
        await new Promise<void>((resolve) => {
          pending = resolve;
        });
      }
    } finally {
      if (!streamDone) {
        aborted = true;
        settlementTracker.interrupt();
        clearAllMessageDeltaThrottles();
        // The consumer can stop because persistence failed. Kill the provider
        // before resolving `done`, so credential cleanup cannot race a live CLI.
        await activeRun?.interrupt().catch(() => undefined);
        await finishStream();
      }
    }
  }

  return { events: events(), done: donePromise };
}
