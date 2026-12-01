import type { ArtifactContext } from "@/agent/artifact-context.ts";
import type { StudioMediaPolicy } from "@/agent/message-execution-context.ts";
import type { StoredRouteDecisionV1 } from "@/agent/model-capabilities/persistence.ts";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import type { PromptSkillBindingSnapshot } from "@/agent/prompt-skill-bindings.ts";
import type { CursorExecutionRouteReason } from "@/agent/providers/cursor/routing.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import type { TurnTouchedFile } from "@/agent/turn-touched-files.ts";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import type { ExtractedGeneratedVideo } from "@/monitoring/mcp-generated-video-extractor.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type {
  AgentInterruptReason,
  AgentProviderId,
  MessageAuthorPayload,
  PromptAppPayload,
  PromptSkillPayload,
} from "@/shared/types/events.ts";
import type { AgentTurnUsageSnapshot } from "./agent-turn-usage.ts";

/** Read-only compatibility shape for artifact repair rows queued by older workers. */
export type AgentServerFollowUpState =
  | { kind: "presentation_repair"; attempt: number }
  | { kind: "landing_quality_repair"; attempt: 1; artifactPath: string };

export interface AgentTurnJobPayload {
  sessionId: string;
  taskId: string;
  messageId: string;
  /**
   * The user who started this turn — sender, question answerer, commenter, or
   * schedule creator — and so its billing actor. Absent on jobs from older APIs.
   */
  actorUserId?: string;
  /**
   * Follow-up text submitted while another turn was already running.
   * The API cannot safely write it into agent_messages immediately because
   * the active provider stream is still allocating seq values.
   */
  queuedUserMessage?: string;
  /** User who authored a queued follow-up; persisted when the worker starts that turn. */
  queuedUserAuthor?: MessageAuthorPayload;
  /**
   * Set on the follow-up Studio queues to continue a reply it cut off, naming
   * the cut (`studio-cut-continuation.ts`); persisted on its user message.
   */
  continuation?: AgentInterruptReason;
  /** The cut turn's user message a continuation picks up; a newer user message supersedes it. */
  continuesMessageId?: string;
  /** Server-owned cross-chat delivery lineage; one-hop delivery is the current policy. */
  projectChatDeliveryDepth?: number;
  /**
   * Origin of a project-chat post queued behind a busy chat's turn. The worker
   * writes it as the labeled note when it starts that turn (process-boundary
   * data: parsed by `parseQueuedAgentPost`).
   */
  queuedAgentPost?: unknown;
  /** User-selected Skills attached to a queued follow-up, shown on replay. */
  queuedUserSkills?: PromptSkillPayload[];
  /** Installed MCP apps picked from the `/` menu on a queued follow-up, shown on replay. */
  queuedUserApps?: PromptAppPayload[];
  /** Exact server-owned skill versions executed for a queued follow-up. */
  queuedUserSkillBindings?: PromptSkillBindingSnapshot[];
  /** Files attached to a queued follow-up, shown on replay and passed as prompt context. */
  queuedUserAttachments?: PromptAttachment[];
  /** Video Studio selection carried on a queued follow-up; persisted with the message. */
  queuedVideoContext?: VideoSelectionContext;
  /** Artifact bundle/file carried on a queued follow-up; persisted with the message. */
  queuedArtifactContext?: ArtifactContext;
  /**
   * The session's Stop count when this follow-up was accepted. A Stop pressed
   * after that cancels it; otherwise it runs once the turn ahead of it settles,
   * including a turn the user stopped just before sending it.
   */
  acceptedAtStopGeneration?: number;
  /** Server-owned quota-passed media authority for a delayed accepted follow-up. */
  studioMediaPolicy?: StudioMediaPolicy;
  /** Server-owned selection before Cursor-first routing for the durable receipt. */
  requestedProvider?: AgentProviderId;
  requestedModel?: string;
  routingReason?: CursorExecutionRouteReason;
  /**
   * The admitted decision, carried because this path persists the message
   * LATER. A follow-up sent while a turn streams is queued rather than written
   * immediately, so without this the decision resolved at admission is dropped
   * and the message lands with none — no durable record of the route, and
   * nothing for the worker to refuse a stale route against. Parsed at the
   * boundary like every other queued field.
   */
  routeDecision?: StoredRouteDecisionV1;
  /**
   * The team the API admitted this turn against, carried for the same reason: a follow-up
   * queued behind a running turn (or a Studio-cut continuation) has no message until the
   * worker writes it, and that message must record the team that admitted it, not whatever
   * the live rule names at pickup (`AGENT_MESSAGE_PAYER_TEAM_FIELD`). Parsed at the boundary.
   */
  payerTeamId?: string;
  /** User-selected model override for this turn. */
  model?: string;
  /** User-selected image-generation model for the imagegen MCP server. */
  imageModel?: string;
  /** User-selected video-generation model for the imagegen MCP server. */
  videoModel?: string;
  /** User-selected reasoning level for this turn. */
  reasoningEffort?: AgentReasoningEffort;
  /**
   * The accepted message is the task's first eligible user turn.
   * The worker owns the bounded Instant Read call before seeding the turn seq.
   */
  instantReadCandidate?: boolean;
  /** Boundary-validated one-shot retry override. Personal auth is never client-selectable. */
  authSourceOverride?: "studio";
  /** Server-authored prompt for an internal continuation turn; never rendered as a user message. */
  serverPrompt?: string;
  /** Legacy server-only discriminator. New workers never create artifact repair continuations. */
  serverFollowUp?: AgentServerFollowUpState;
  /** Usage carried by older queued continuation rows for one scheduled-run execution. */
  scheduledRunAccumulatedUsage?: AgentTurnUsageSnapshot;
  /** Compatibility input from older callers. Ignored by the v2-only worker. */
  legacyRunId?: string;
  /**
   * Set when the scheduler daemon fired this turn. The worker reports the
   * settled turn (status + per-turn usage) back to the scheduling store via
   * `onTurnSettled` so the execution row gets a real cost/token snapshot
   * instead of staying at $0.
   */
  scheduledRunExecutionId?: string;
  /** Effective provider chosen for the scheduled execution; never user-supplied. */
  scheduledRunExecutionProvider?: AgentProviderId;
}

export interface AgentSuccessfulTurnResult {
  outcome?: "completed";
  turnNotice?: string;
  /** Exact committed project-file/publication facts for the durable receipt. */
  workspaceSync?: WorkspaceSyncResult | null;
  /** A post-sync failure keeps the exact sync facts while settling the turn as failed. */
  postTurnError?: unknown;
}

export interface AgentSuccessfulTurnInput {
  session: AgentSession;
  payload: AgentTurnJobPayload;
  runtimeBackendKind: RuntimeBackendKind;
  /** Non-fatal workspace pull notice already classified from the structured bridge result. */
  workspacePullNotice?: string;
  /** Exact normalized paths changed by this provider turn and its sandbox pull. */
  touchedFiles: readonly TurnTouchedFile[];
  /** Already-resolved current-chat metadata root for post-turn finalization. */
  chatContextRoot?: string | null;
  /**
   * Videos the imagegen MCP server reported producing during this turn. The
   * confined tool cannot reach the ordering chat's private manifest, so their
   * file cards are registered here, against the settled workspace.
   */
  generatedVideos: readonly ExtractedGeneratedVideo[];
  /** Shared best-effort timing accumulator for Studio-owned post-turn stages. */
  timingMarks: TurnTimingMarks;
  /** Aborts when the project save lock is lost; the Files sync stops before its next write. */
  saveFence?: AbortSignal;
}

export interface AgentFailedTurnWorkspaceWritesInput {
  session: AgentSession;
  payload: AgentTurnJobPayload;
  touchedFiles: readonly TurnTouchedFile[];
  timingMarks: TurnTimingMarks;
  /** Aborts when the project save lock is lost; the Files sync stops before its next write. */
  saveFence?: AbortSignal;
}

export interface SettlementRecoveryWorkspaceInput extends AgentFailedTurnWorkspaceWritesInput {
  chatContextRoot: string | null;
  mode: "successful" | "failed";
}
