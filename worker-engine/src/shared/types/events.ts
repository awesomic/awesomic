/**
 * Event types for the run event bus.
 *
 * Two unions live here:
 *   1. Legacy `EventType` / `RunEvent` / `EventEnvelope` — drives the v1
 *      pipeline orchestrator's SSE stream. Kept until Phase 3 cleanup
 *      drops the run orchestrator.
 *   2. `AgentEventType` / `AgentEventEnvelope` — drives the v2 agent loop
 *      (`agent/loop.ts`). One row per conversation step.
 *
 * The v2 union is wider than v1 because the agent loop emits granular
 * SDK message types (thinking, file_write, sub_agent lifecycle) the v1
 * pipeline never had.
 */

import type {
  ProviderAuthSource,
  ProviderSubscriptionErrorCode,
} from "@/integrations/provider-subscription-contract.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { BriefMessageWire } from "@/shared/types/brief-plan.ts";
import type { TurnResult } from "@/shared/types/turn-result.ts";

// ───────────────────── v1 (legacy, removed in Phase 3) ─────────────────────

export type EventType = "lifecycle" | "step" | "tool" | "artifact" | "error" | "image" | "text" | "sub_agent";

export interface RunEvent {
  id: string;
  run_id: string;
  seq: number;
  type: EventType;
  payload: Record<string, unknown>;
  created_at: Date;
}

export interface EventEnvelope {
  id: string;
  run_id: string;
  seq: number;
  type: EventType;
  payload: Record<string, unknown>;
  created_at: Date;
}

// ───────────────────────────── v2 (agent loop) ─────────────────────────────

/**
 * Discriminator values matching `agent_messages.message_type`.
 * `lifecycle` covers session-level transitions (queued / running / idle /
 * interrupted). Everything else covers a single SDK message kind.
 */
export const AGENT_EVENT_TYPE_BOOT_NOTE = "boot_note" as const;
export const AGENT_BOOT_NOTE_KIND_INSTANT_READ = "instant_read" as const;

export type AgentEventType =
  | "lifecycle"
  | "message"
  | "thinking"
  | "tool_use"
  | "tool_result"
  | "agent_question"
  | "agent_answer"
  | "file_write"
  | "sub_agent"
  | "compact_boundary"
  | "model_fallback"
  | "tool_summary"
  | typeof AGENT_EVENT_TYPE_BOOT_NOTE
  | "error";

export const AGENT_PROVIDER_IDS = ["claude", "codex", "opencode", "cursor"] as const;
export type AgentProviderId = (typeof AGENT_PROVIDER_IDS)[number];

/**
 * `queued` — the API claimed the session as the double-submit lock and
 * enqueued the turn, but the single-concurrency worker hasn't picked it up
 * yet. Distinct from `running` so a turn waiting behind another generation
 * isn't shown as actively executing (prod-e2e 2026-05-26, P1-5). The worker
 * flips `queued` → `running` on pickup (queue/agent-worker.ts).
 */
export const AGENT_SESSION_COMPACTING_STATUS = "compacting" as const;

export type AgentSessionStatus =
  | "idle"
  | "queued"
  | "running"
  | "awaiting_user"
  | typeof AGENT_SESSION_COMPACTING_STATUS
  | "interrupted"
  | "error"
  | "archived";

/**
 * What one settled turn did to the session's consecutive-failure streak — the
 * value the settlement derives once and hands to BOTH `recordTurnOutcome` and
 * its own terminal lifecycle envelope.
 *
 * It exists because a lifecycle `status` cannot answer that question: `queued`
 * is written when a turn settles into a follow-up (streak reset) AND when the
 * next turn is merely admitted (streak untouched), and `error` is written for
 * an operational failure (streak extended) AND for a `needs_work` finalization
 * (streak reset). Anything reading the streak boundary back off the transcript
 * has to read what the settlement recorded, not re-derive it from the status.
 */
export const TURN_FAILURE_STREAK_RESET = "reset" as const;
export const TURN_FAILURE_STREAK_CONTINUED = "continued" as const;
export type TurnFailureStreakOutcome = typeof TURN_FAILURE_STREAK_RESET | typeof TURN_FAILURE_STREAK_CONTINUED;

export const AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED = "session.thread_recovered" as const;
/**
 * Why a turn settled `interrupted` when the user did not press Stop. Absent on
 * an `interrupted` row means the user's Stop (or a row written before this
 * field existed), so every reader must treat absence as a Stop.
 */
export const AGENT_INTERRUPT_REASON_WORKER_RESTART = "worker_restart" as const;
/** The turn's shared project computer restarted under it (its session limit, `sandbox/project-vm-errors.ts`). */
export const AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT = "project_vm_session_limit" as const;
export const AGENT_INTERRUPT_REASONS = [
  AGENT_INTERRUPT_REASON_WORKER_RESTART,
  AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT,
] as const;
export type AgentInterruptReason = (typeof AGENT_INTERRUPT_REASONS)[number];
/** Whether a stored `interrupt_reason` names a Studio cut; anything else reads as the user's Stop. */
export function isAgentInterruptReason(value: unknown): value is AgentInterruptReason {
  return (AGENT_INTERRUPT_REASONS as readonly unknown[]).includes(value);
}
/**
 * What a not-yet-started turn is waiting on. A `running` lifecycle row with
 * `runtime_preparation: "project_computer"` means the turn waits for the
 * project's shared VM to wake or boot; the next row without it (or the first
 * assistant output) ends the wait. Mirrored in `ui/src/api/agent-session.ts`.
 */
export const AGENT_RUNTIME_PREPARATIONS = ["project_computer"] as const;
export type AgentRuntimePreparation = (typeof AGENT_RUNTIME_PREPARATIONS)[number];
export const AGENT_MESSAGE_DELTA_EVENT = "message.delta" as const;
/**
 * Named SSE heartbeat on the chat event stream. A comment line would be
 * invisible to `EventSource`, so the browser could never tell a quiet chat
 * from a connection a network change silently stranded. Carries no `id`, so it
 * never moves the client's resume point. Mirrored in `ui/src/api/agent-session.ts`.
 */
export const AGENT_SESSION_KEEPALIVE_EVENT = "keepalive" as const;
export const PROVIDER_AUTH_PROVENANCE_FIELD_NAMES = {
  authSource: "auth_source",
  provider: "provider",
} as const;

/**
 * The runtime a turn ACTUALLY ran on, named on the lifecycle envelope.
 *
 * Issue #1797 asks the transcript to show the runtime alongside the requested
 * and effective route. It deliberately is NOT recorded next to them on the user
 * message: at that instant the turn has not been dispatched and the runtime is
 * genuinely unknown. `agent/route-facts.ts` says so in its own words — a route
 * fact is "a property of the runtime **class** … never a prediction that a
 * particular acquired instance will succeed" — and the drift the contract
 * permits runs in exactly the direction that would produce a wrong label:
 * `revalidateRouteDecision` refuses `isolated_sandbox -> host` and deliberately
 * allows `host -> sandbox`, so an admission-time value could read "host" for a
 * turn that ran in a sandbox.
 *
 * The lifecycle envelope is emitted strictly AFTER runtime acquisition, so the
 * value there is observed rather than predicted. It is also the only place that
 * can tell a user's own DigitalOcean droplet from a throwaway Vercel microVM:
 * the contract's `RuntimeKind` has two values and cannot.
 *
 * Absent means "not recorded" — never "host".
 */
export const RUNTIME_BACKEND_PROVENANCE_FIELD_NAME = "runtime_backend" as const;

export const PROVIDER_INIT_SUMMARY_FIELD_NAMES = {
  lifecycle: "provider_init",
  claudeCodeVersion: "claude_code_version",
  toolCount: "tool_count",
  toolNames: "tool_names",
  mcpServerCount: "mcp_server_count",
  mcpServerNames: "mcp_server_names",
} as const;

export interface ProviderInitSummary {
  provider: AgentProviderId;
  model?: string;
  claude_code_version?: string;
  tool_count: number;
  tool_names: string[];
  mcp_server_count: number;
  mcp_server_names: string[];
}

export interface LifecyclePayload {
  type: "lifecycle";
  status: AgentSessionStatus;
  /** Named lifecycle signal for provider self-heal. */
  event?: typeof AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED;
  /** Set only on an `interrupted` row the user did not cause; see `AGENT_INTERRUPT_REASONS`. */
  interrupt_reason?: AgentInterruptReason;
  /**
   * What this settled turn did to the consecutive-failure streak. Present only
   * on an envelope that IS a recorded turn outcome; a `queued` admission and a
   * user interrupt record no outcome and so carry nothing here.
   */
  failure_streak?: TurnFailureStreakOutcome;
  /**
   * Why a failed attempt that persists no error row failed. Only the pre-run
   * settlement writes it, next to `failure_streak`: its error row is left to the
   * outer loop, which writes none while a redelivery remains, so this marker is
   * the only evidence the breaker's scan can read for that attempt.
   */
  cause_code?: AgentTurnFailureCause;
  /** Sanitized provider startup context, recorded only for a session's first provider conversation. */
  provider_init?: ProviderInitSummary;
  /** Best-effort per-turn latency/copy telemetry; absent when a boundary was not reached. */
  timing?: TurnTimingPayload;
  /** Collaborator-safe root-turn provenance. Never carries account identity. */
  auth_source?: ProviderAuthSource;
  provider?: Extract<AgentProviderId, "claude" | "codex">;
  /**
   * Which runtime this turn actually ran on, observed after acquisition. See
   * `RUNTIME_BACKEND_PROVENANCE_FIELD_NAME`. Absent = not recorded, not "host".
   */
  runtime_backend?: RuntimeBackendKind;
  task_vm_recovery?: TaskVmRecoveryPayload;
  /** Set while a dropped provider run waits to resume its session; see `queue/provider-drop-continuation.ts`. */
  provider_reconnect?: ProviderReconnectPayload;
  /** Set while the turn waits for its runtime; see `AGENT_RUNTIME_PREPARATIONS`. */
  runtime_preparation?: AgentRuntimePreparation;
  /** Frozen non-secret personal-auth failure code for deterministic recovery UI. */
  error_code?: ProviderSubscriptionErrorCode;
  /**
   * On a `risk_ack_required` refusal only: the id of the owner's account that
   * needs the updated terms (the first ready account in their order). An opaque
   * id, never the label: every route that resolves it is owner-scoped, so only
   * the owner's card can name the account.
   */
  account_id?: string;
  /**
   * Set on the settled turn a free trial stopped because today's allowance ran
   * out. The chat shows the notice and renders `refills_at` in the reader's time;
   * the final day also carries `ends_at` because it has no future refill.
   */
  trial_stop?: { reason: "trial_daily_used"; refills_at?: string; ends_at?: string };
  usage?: {
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    reasoningTokens?: number;
    costUsd?: number;
  };
}

export interface TurnTimingPayload {
  queue_wait_ms?: number;
  sandbox_acquire_ms?: number;
  workspace_push_ms?: number;
  workspace_push_files?: number;
  workspace_push_bytes?: number;
  /** Which seed path actually ran: a cold persistent restore, a warm incremental push, or a full push. */
  workspace_push_mode?: "restore" | "incremental" | "full";
  /** Whether that seed transferred everything it selected. */
  workspace_push_completion?: "completed" | "incomplete";
  /** Highest-count key of the seed's skipped map, or null when nothing was skipped. */
  workspace_push_skip_reason?: string | null;
  cli_spawn_to_first_event_ms?: number;
  first_assistant_ms?: number;
  last_assistant_ms?: number;
  pull_ms?: number;
  image_outcome_ms?: number;
  finalize_ms?: number;
  render_fit_ms?: number;
  checkpoint_ms?: number;
  project_sync_ms?: number;
  auto_publish_ms?: number;
  file_ready_publish_ms?: number;
  project_sync_files?: number;
  project_sync_bytes?: number;
  sync_ms?: number;
}

/**
 * What Studio was asked for and what it actually ran, for one turn.
 *
 * Wire shape only — the projection that fills it lives in
 * `agent/message-execution-context.ts`, next to the stored context it reads, so
 * the SSE and REST transcripts cannot disagree about what a stored route means.
 * Every field is closed or bounded by that parser before it reaches here.
 */
export interface AgentMessageRouteProvenance {
  requested_provider: AgentProviderId;
  requested_model: string;
  effective_provider: AgentProviderId;
  effective_model: string;
  reasoning_effort: string | null;
  reason: string | null;
  /**
   * Which account was charged for this turn. `null` means the transcript row
   * predates durable charged identity — NOT that Studio paid. The catalog
   * cannot answer this on its own: the same native model bills to Studio's key
   * or to the user's own subscription depending on how the turn was admitted.
   */
  billing_identity: string | null;
}

export interface MessagePayload {
  type: "message";
  role: "assistant" | "user";
  text: string;
  /**
   * Present only on a user message whose stored context recorded what was
   * requested. Absent — not null — when the transcript predates Cursor-first
   * provenance: the honest answer there is "unknown", and copying the effective
   * tuple into the requested slot would manufacture a request nobody made.
   */
  route?: AgentMessageRouteProvenance;
  /** Server-owned lineage for a queued project-chat delivery. */
  projectChatDeliveryDepth?: number;
  /**
   * Present only on the user row Studio wrote to continue a reply it cut off
   * (`queue/studio-cut-continuation.ts`); names the cut. The chat shows it
   * as a Studio note, not as something the person typed.
   */
  continuation?: AgentInterruptReason;
  /** Provider-native message id used to supersede its transient text overlay. */
  messageId?: string;
  skills?: PromptSkillPayload[];
  /** Installed MCP apps the user picked from the `/` menu for this turn. */
  apps?: PromptAppPayload[];
  /**
   * The structured brief the brief planner composed (AWE-242). Present only on
   * the first user message of a planned task, so the chat can show "Your brief"
   * instead of the raw text block.
   */
  brief?: BriefMessageWire;
  attachments?: PromptAttachmentPayload[];
  /**
   * Preview comments this message was generated from (Solve-with-AI / Send-to-AI,
   * single or batch). Carried as structured metadata — not parsed from `text` —
   * so the chat can render clickable tag-chips that open the pin, and the agent
   * prompt can read each pin's coordinates/context. Mirrors `skills` (lives in
   * the message content envelope; no separate join table).
   */
  comments?: CommentRefPayload[];
  author?: MessageAuthorPayload;
  /**
   * Present only on an assistant note another chat's agent posted into this
   * chat (`projects/project-chats.ts`). The transcript labels it with its
   * origin, and the next agent here reads it as coming from that chat.
   */
  agentPost?: AgentPostPayload;
  /**
   * Present only on a final assistant reply that closes a long stretch of
   * chat (`agent/chat-recap-updater.ts`): a tiny plain-language "Done / Next"
   * recap shown under the reply and replayed to the agent with it.
   */
  recap?: string;
  /**
   * Present only on a final assistant reply whose turn made something the user
   * can look at (`agent/turn-result-updater.ts`): the kind and main file the
   * chat shows as a result card under the reply.
   */
  result?: TurnResult;
  /**
   * Present only on the first note of a chat an agent created with a chosen
   * reasoning effort. The composer preselects it when a person opens the chat.
   */
  requestedEffort?: "low" | "medium" | "high" | "xhigh";
  /**
   * Present only on a `run_agent` sub-agent's final answer the turn posted into
   * the chat (`loop.ts`). It is never the turn's own reply (settlement binds
   * the root's), and `model` names the sub-agent's model.
   */
  runAgentReply?: { occurrenceId: string; provider: AgentProviderId };
  /**
   * Present only on the reply a turn posts when its Agent Fusion proposals
   * settled but the parent never ran: the synthesis prompt the chat's next
   * parent run combines (`agent/agent-call/fusion-pending-synthesis.ts`).
   */
  fusionSynthesisPending?: { prompt: string; panel: Array<{ tag: string; model?: string }> };
  subagentId?: string;
  model?: string;
}

/** Where a project-chat note came from. */
export interface AgentPostPayload {
  sourceTaskId: string;
  sourceTitle: string;
  /** The user message of the turn that wrote it; the per-turn write cap counts these. */
  sourceMessageId: string;
  /** Stable queue identity used to recover a note when Redis enqueue fails after commit. */
  destinationTurnId?: string;
  /** The target session's Stop count when the note was admitted; a Stop since then cancels its turn. */
  acceptedAtStopGeneration?: number;
  /** The team the post was admitted against; a re-delivery bills it, not today's memberships. */
  payerTeamId?: string;
  requestedBy: { id: string; name: string };
}

/**
 * Live-only assistant text. This rides the chat side-channel without a
 * persisted seq; the final `MessagePayload` remains the replay source of truth.
 */
export interface AgentMessageDeltaEnvelope {
  type: typeof AGENT_MESSAGE_DELTA_EVENT;
  sessionId: string;
  messageId: string;
  textDelta: string;
}

export interface CommentRefPayload {
  id: string;
  text: string;
  x: number | null;
  y: number | null;
  page: string | null;
  viewport: string | null;
}

export type MessageAuthorPayload =
  | {
      id: string;
      email: string;
      name: string;
      avatarUrl: string | null;
      via?: { grantId: string; clientLabel: string };
      detached?: never;
    }
  | { detached: true; id?: never; email?: never; name?: never; avatarUrl?: never };

export interface PromptAppPayload {
  installationId: string;
  slug: string;
  displayName: string;
}

export interface PromptSkillPayload {
  id: string;
  slug: string;
  name: string;
  insertAt?: number;
}

export interface PromptAttachmentFilePayload {
  fileId: string;
  name: string;
  mimeType: string | null;
  workspacePath: string;
}

export interface PromptImageAttachmentPayload extends PromptAttachmentFilePayload {
  type: "image";
  mask?: PromptAttachmentFilePayload;
  insertAt?: number;
}

export interface PromptFileAttachmentPayload extends PromptAttachmentFilePayload {
  type: "file";
  insertAt?: number;
}

export type PromptAttachmentPayload = PromptImageAttachmentPayload | PromptFileAttachmentPayload;

export interface ThinkingPayload {
  type: "thinking";
  text: string;
  subagentId?: string;
}

/** What kind of personal credential a call used (`agent/personal-connection-use.ts`). */
export type PersonalConnectionKind = "app" | "agent_tool" | "key" | "github";

/** Server-written on a call that used the turn author's own credential in a chat other people can open. */
export interface PersonalConnectionMark {
  kind: PersonalConnectionKind;
  /** The turn author's display name; null when they have none. */
  owner_name: string | null;
}

export interface ToolUsePayload {
  type: "tool_use";
  toolName: string;
  toolUseId: string;
  input: unknown;
  subagentId?: string;
  personal_connection?: PersonalConnectionMark;
}

export interface ToolResultPayload {
  type: "tool_result";
  toolUseId: string;
  output: unknown;
  isError: boolean;
  subagentId?: string;
}

export interface AgentQuestionOption {
  id: string;
  label: string;
  description: string;
  preview?: string;
}

export interface AgentQuestionPayload {
  type: "agent_question";
  questionId: string;
  toolUseId?: string;
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multiSelect: boolean;
  allowFreeText: boolean;
  status: "pending" | "answered";
  selectedOptionIds?: string[];
  freeText?: string | null;
}

export interface AgentAnswerPayload {
  type: "agent_answer";
  questionId: string;
  selectedOptionIds: string[];
  selectedOptions: AgentQuestionOption[];
  freeText?: string | null;
  text: string;
  /** Server-owned: the signed-in person who answered. A queued answer turn is theirs to pay for. */
  author?: MessageAuthorPayload;
  /** Server-owned execution fact; never accepted from the answer request body. */
  executionContext?: {
    provider: AgentProviderId;
    studioMediaPolicy: { kind: "standard" };
    /** The team the resumed turn was admitted against (`AGENT_MESSAGE_PAYER_TEAM_FIELD`). */
    payerTeamId?: string;
  };
}

export interface FileWritePayload {
  type: "file_write";
  path: string;
  size: number;
  mimeType: string;
  deletedAt?: null | string;
  subagentId?: string;
  /**
   * Set by the sub-agent runner on the write of a child that worked in an isolated throwaway copy:
   * the file is not one the project holds, so no result card counts it. A sub-agent write without
   * the mark landed in the chat's own project folder (a shared child, or a provider's own sub-agent).
   */
  isolatedWorkspace?: boolean;
}

export interface SubAgentPayload {
  type: "sub_agent";
  kind: "started" | "completed" | "errored";
  agentName: string;
  subagentId: string;
  /**
   * Why an `errored` child stopped, as its producer reported it: a Claude Task
   * child's own `summary` (bounded and single-line in `subagent-failure-cause.ts`;
   * the bare status `failed`/`stopped` when no summary came), or an Agent Fusion
   * child's `session.error` text (`agent-call/runner.ts`). Absent on
   * `started`/`completed`.
   */
  failureCause?: string;
  /** Concrete child model selected at start or reported by the provider at settlement. */
  model?: string;
  /** Runtime provider that actually executed this child (may differ from the Studio tag). */
  executionProvider?: AgentProviderId;
  /** Concrete runtime model used by executionProvider. */
  executionModel?: string;
}

export const CONTEXT_COMPACTION_ERROR_CODES = {
  failed: "context_compaction_failed",
  expired: "context_compaction_expired",
} as const;

export type ContextCompactionErrorCode =
  (typeof CONTEXT_COMPACTION_ERROR_CODES)[keyof typeof CONTEXT_COMPACTION_ERROR_CODES];

export type ContextCompactionErrorReason =
  | "not_enough_messages"
  | "summary_unavailable"
  | "input_exceeds_summary_limit"
  | "summary_timeout"
  | "provider_failure"
  | "provider_changed"
  | "session_archived";

/**
 * Closed taxonomy for a production agent-turn failure's *real* cause, carried
 * alongside `message` (never replacing it — trusted provider messages remain
 * adapter-extracted text, while Studio-owned messages stay
 * `sanitizeTaskConversationError` output). Production evidence (2026-08-06)
 * showed 89% of failed sessions recording only the generic retries-exhausted
 * message, discarding the real cause. Mirrored in
 * `ui/src/api/agent-session.ts` (parity-tested) — the same pattern as
 * `CONTEXT_COMPACTION_ERROR_CODES` above.
 *
 * `post_turn_finalization_failed` is the one class no provider-shaped member
 * can describe: the provider turn SUCCEEDED and Studio's own post-turn
 * finalization then threw (production 2026-08-13 — `page: Target page, context
 * or browser has been closed`, Playwright's api-name prefix on a browser that
 * died under presentation render-fit). Filing that under a provider or sandbox
 * cause would be false, and `unclassified` is the deliberate non-answer.
 *
 * `custom_proxy_auth_rejected` is the one member tied to a funding source: the
 * turn ran through the person's own proxy and that proxy answered with an auth
 * failure. The proxy stays connected (a refused sign-in is a hint, not a
 * disconnect), so the cause is what lets the transcript tell its owner what to
 * do instead of showing the proxy's raw 401 as if the model provider had refused.
 *
 * `provider_capacity` is the one member read from the provider's own words:
 * Codex answered "Selected model is at capacity", a temporary refusal of a
 * healthy request. The Codex event mapper names it, and only that adapter, so
 * the queue can resume the same session later instead of ending the turn
 * (`queue/provider-drop-continuation.ts`).
 *
 * `studio_provider_billing_exhausted` is the other member tied to a funding
 * source: Studio paid for the turn and the model provider refused it because
 * Studio's own account ran out of money (Claude's "Credit balance is too low",
 * Codex's "Quota exceeded"). That text reads like the person's own billing
 * problem, so the cause swaps it for fixed copy and tells Studio at once
 * (`agent/provider-auth/studio-provider-billing.ts`). A person's own
 * subscription or proxy running out keeps its personal-limit handling.
 *
 * `sandbox_unavailable` is a Vercel Sandbox that could not be acquired
 * (`SandboxUnavailableError`): a per-chat `acquireChatSandbox` that retried and
 * gave up, or a project chat's shared VM that the project VM lease's `attach`
 * could not create or wake. Usually that is before the provider starts; a
 * mid-turn replacement or a settlement recovery can hit it later. A wrapped,
 * more specific cause (a route refusal, a restore or persistent-replacement
 * failure) keeps its own member, and an acquire aborted by anything but its own
 * timeout (Stop, drain, worker shutdown) is not an outage — except a Stop
 * during a per-chat acquire's Vercel 429 wait, which ends on that 429.
 *
 * `studio_provider_circuit_open` is a Talent brief turn Studio did not send to
 * the model provider because Studio's Claude account kept refusing turns for
 * billing a moment ago (`marketplace/brief-provider-circuit.ts`). Nothing was
 * contacted, so it is never counted as one of those refusals; the brief offers
 * its form instead of waiting for a failure already expected.
 */
export const AGENT_TURN_FAILURE_CAUSES = [
  "workspace_restore_failed",
  "workspace_context_incomplete",
  "provider_replay_refused",
  "sandbox_stream_closed",
  "provider_process_exit",
  "provider_setup_failed",
  "turn_limit_reached",
  "retry_refused_unsafe",
  "post_turn_finalization_failed",
  "route_refused_before_provider",
  "custom_proxy_auth_rejected",
  "provider_capacity",
  "studio_provider_billing_exhausted",
  "studio_provider_circuit_open",
  "sandbox_unavailable",
  "unclassified",
] as const;

export type AgentTurnFailureCause = (typeof AGENT_TURN_FAILURE_CAUSES)[number];

/**
 * Opening reserved for bounded route-refusal prose.
 *
 * A refusal is not a crash. Every `RouteRefusalReason` means Studio checked the
 * requested provider/model/effort against the capability contract and stopped
 * BEFORE provider execution: nothing ran, nothing was charged, and no route was
 * substituted. Flattening that to "the generation failed and its retries were
 * exhausted" told the designer the opposite of what happened — that something
 * broke and retrying might help — and hid the one fact that makes the refusal
 * honest, which is the reason for it.
 *
 * The bypass in `sanitizeTaskConversationError` is keyed on
 * `route_refused_before_provider` AND this opening, so it admits only prose
 * built by `routeRefusalMessage` from the closed reason map. A route refusal
 * carrying any other text stays sanitized.
 */
export const ROUTE_REFUSED_MESSAGE_PREFIX = "Studio did not send this to a provider";

/**
 * Opening reserved for bounded, user-actionable workspace-restore prose.
 *
 * `sanitizeTaskConversationError` rewrites Studio-owned error text at the public
 * boundary so raw internal failure strings never reach a designer. That default
 * is correct for an arbitrary crash and wrong for exactly one Studio producer:
 * `diagnoseWorkspaceRestore` already authors bounded, reviewed, user-facing copy
 * naming the cap the project crossed and the action to take. Flattening it to
 * "The agent turn failed. Please retry." discards the only actionable thing the
 * worker knows, and advises a retry that cannot work.
 *
 * The bypass is keyed on `workspace_restore_failed` AND this opening, so it
 * admits only reviewed prose authored with it: that producer, the host re-seed
 * (`sandbox/host-tree-reseed.ts`), and the final-delivery copy for a project
 * computer restart or a failed file copy (`queue/agent-turn-failure-cause.ts`).
 * Untyped restore failures — the
 * completion-marker throws, and jobs enqueued before the typed error shipped —
 * classify to the same cause but do not carry this opening, so they stay
 * sanitized. Producer and consumer share this one literal so the marker cannot
 * drift out of sync with the copy.
 */
export const WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX = "This generation could not start";

interface AgentErrorBasePayload {
  type: "error";
  message: string;
  recoverable: boolean;
  /** Structured, non-secret real cause for this failure. Additive: absent on rows written before this shipped. */
  cause_code?: AgentTurnFailureCause;
  /**
   * Trusted provenance for a failure normalized directly from provider output.
   * Its adapter-extracted message is shown unchanged. Absent on Studio-owned
   * and pre-provider errors; the complete provider payload is never copied.
   */
  provider?: AgentProviderId;
}

export type AgentErrorPayload =
  | (AgentErrorBasePayload & {
      code?: never;
      requestId?: never;
      reason?: never;
      turnContinued?: never;
    })
  | (AgentErrorBasePayload & {
      /** Stable machine-readable correlation for deferred compaction receipts. */
      code: ContextCompactionErrorCode;
      requestId: string;
      reason: ContextCompactionErrorReason;
      turnContinued: boolean;
    });

/**
 * The provider switched models mid-turn after a safety-classifier refusal
 * (claude-agent-sdk `model_refusal_fallback`). Surfaced as a transcript notice
 * so a silent model downgrade is visible instead of inferred from cost/output.
 * `explanation` is unstable human prose — display only, never parse.
 */
export interface ModelFallbackPayload {
  type: "model_fallback";
  trigger: string;
  direction: "retry" | "revert" | "sticky";
  originalModel: string;
  fallbackModel: string;
  category: string | null;
  explanation: string | null;
}

/**
 * Human-readable narration of a batch of preceding tool calls
 * (claude-agent-sdk `tool_use_summary`). `precedingToolUseIds` ties the summary
 * back to the tool_use rows it describes.
 */
export interface ToolSummaryPayload {
  type: "tool_summary";
  summary: string;
  precedingToolUseIds: string[];
}

export interface ProviderReconnectPayload {
  /** 1-based continuation this wait leads to. */
  attempt: number;
  max_attempts: number;
  /** ISO time the resumed run starts. */
  retry_at: string;
  /** Set when the provider said its model is busy; absent for a dropped connection. */
  cause?: Extract<AgentTurnFailureCause, "provider_capacity">;
}

export interface TaskVmRecoveryPayload {
  state: "reconnecting" | "reconnected" | "failed";
  published_count: number;
  synced_count: number;
  skipped_count: number;
  loss: "known" | "unknown";
  known_loss_count: number;
}

export interface BootNotePayload {
  /** Optional internal discriminator; omitted from the fixed wire payload. */
  type?: typeof AGENT_EVENT_TYPE_BOOT_NOTE;
  kind: typeof AGENT_BOOT_NOTE_KIND_INSTANT_READ;
  text: string;
  turn_id: string;
}

/**
 * Marks where the conversation was compacted: the provider session was reset
 * and `summary` replaces everything up to `compactedThroughSeq` for the model's
 * context (the verbatim transcript is kept for the UI). `trigger` is `manual`
 * (a /compact request) or `auto` (the cost-threshold guard). See
 * .agents/cost-optimizations.md + agent/compaction/.
 */
/**
 * Server-measured token accounting captured when the boundary committed.
 * `triggerTokens` is the session context size that crossed the threshold, and
 * `triggerSource` says how it was measured: reported by the provider for the
 * latest request, or estimated from the stored transcript. Rows written before
 * `triggerSource` existed carry a cumulative usage sum there instead — a spend
 * measure, not a context size. All fields are absent on paths that did not
 * evaluate the trigger (e.g. manual).
 */
export const COMPACT_TRIGGER_SOURCES = ["observed", "transcript_estimate"] as const;
export type CompactTriggerSource = (typeof COMPACT_TRIGGER_SOURCES)[number];

export interface CompactBoundaryMetrics {
  triggerTokens?: number;
  triggerSource?: CompactTriggerSource;
  thresholdTokens?: number;
  contextWindowTokens?: number;
  model?: string;
}

interface CompactBoundaryBasePayload {
  type: "compact_boundary";
  summary: string;
  compactedThroughSeq: number;
  metrics?: CompactBoundaryMetrics;
}

export type CompactBoundaryPayload =
  | (CompactBoundaryBasePayload & { trigger: "manual" | "auto"; requestId?: never })
  | (CompactBoundaryBasePayload & { trigger: "deferred"; requestId: string });

export type AgentEventPayload =
  | LifecyclePayload
  | MessagePayload
  | ThinkingPayload
  | ToolUsePayload
  | ToolResultPayload
  | AgentQuestionPayload
  | AgentAnswerPayload
  | FileWritePayload
  | SubAgentPayload
  | CompactBoundaryPayload
  | ModelFallbackPayload
  | ToolSummaryPayload
  | BootNotePayload
  | AgentErrorPayload;

/**
 * An event as persisted in `agent_messages` and broadcast over SSE.
 *
 * `parentId` threads `tool_result` back to its `tool_use` row.
 * `subagentId` is non-null when the event was emitted inside a subagent
 * (Task tool invocation) so the UI can scope or collapse subagent transcripts.
 */
export interface AgentEventEnvelope {
  id: string;
  session_id: string;
  seq: number;
  role: "user" | "assistant" | "system" | "tool";
  message_type: AgentEventType;
  content: AgentEventPayload;
  parent_id: string | null;
  subagent_id: string | null;
  created_at: Date;
}

/** Per-message-type narrowing helper. */
export function isAgentEventOf<T extends AgentEventType>(
  envelope: AgentEventEnvelope,
  type: T,
): envelope is AgentEventEnvelope & {
  content: T extends typeof AGENT_EVENT_TYPE_BOOT_NOTE ? BootNotePayload : Extract<AgentEventPayload, { type: T }>;
} {
  return envelope.message_type === type;
}
