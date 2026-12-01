import type { AgentProvider, AgentSessionStatus } from "./agent-session";
import type { TaskHoldReason } from "./schemas";

export type RunStatus = "accepted" | "queued" | "running" | "compacting" | "waiting_review" | "completed" | "failed";

export type EventType = "lifecycle" | "step" | "tool" | "artifact" | "error" | "text" | "sub_agent";

export type TaskStatus = "draft" | "running" | "review" | "completed" | "failed" | "on_hold";

export type CommentStatus = "open" | "in_progress" | "resolved";

/**
 * Generation format committed at brief time. Mirrors the worker's persisted
 * `runs.payload.presentation.format`. Single source of truth — `api/artifacts`
 * and other API modules import from here so the union can't drift across surfaces.
 */
export type PresentationFormat = "html" | "pptx";

/**
 * Distinct human participant in a chat (message or comment author), excluding
 * the requesting user. `avatarUrl` is often null — the UI falls back to initials.
 */
export interface ChatParticipant {
  userId: string;
  name: string | null;
  email: string;
  avatarUrl: string | null;
}

export interface Run {
  id: string;
  taskId: string;
  status: RunStatus;
  sessionId: string;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  parentRunId: string | null;
  revisionFeedback: string | null;
}

export interface RunDebugEventSummary {
  seq: number;
  type: EventType;
  createdAt: string;
  payloadKeys: string[];
  payloadPreview: string;
}

export interface RunDebugStep {
  id: string;
  phase: string;
  role: string;
  status: string;
  attempt: number;
  timeoutMs: number;
  startedAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
  elapsedMs: number | null;
  idleMs: number | null;
  inputSummary: {
    keyCount: number;
    briefChars: number;
    briefPreview: string;
    upstreamPhaseCount: number;
    hasRevision: boolean;
  };
}

export interface RunDebugSnapshot {
  run: {
    id: string;
    taskId: string;
    role: string;
    status: RunStatus;
    parentRunId: string | null;
    currentStepId: string | null;
    startedAt: string | null;
    updatedAt: string | null;
    endedAt: string | null;
    ageMs: number | null;
    idleMs: number | null;
    durationMs: number | null;
    error: string | null;
  };
  activeStep: RunDebugStep | null;
  steps: {
    total: number;
    byStatus: Record<string, number>;
    duplicatePhases: string[];
    items: RunDebugStep[];
  };
  events: {
    total: number;
    byType: Record<string, number>;
    last: RunDebugEventSummary | null;
    lastStep: RunDebugEventSummary | null;
    lastLifecycle: RunDebugEventSummary | null;
    lastDetail: RunDebugEventSummary | null;
  };
  activity: {
    lastActivityAt: string | null;
    source: "run" | "step" | "event" | null;
    idleMs: number | null;
    heartbeatIntervalMs: number;
    stallThresholdMs: number;
  };
  diagnosis: {
    stalled: boolean;
    reasons: string[];
  };
  generatedAt: string;
}

export interface RunEvent {
  id: string;
  runId: string;
  seq: number;
  type: EventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type CommentViewport = "desktop" | "tablet" | "mobile";

export interface Comment {
  id: string;
  taskId?: string | null;
  runId: string | null;
  sessionId?: string | null;
  sourceCommentId?: string | null;
  sourceRunId?: string | null;
  stepId: string;
  text: string;
  status: CommentStatus;
  nodeId: string | null;
  x: number | null;
  y: number | null;
  viewport: CommentViewport;
  artifactVersion: number | null;
  author: string | null;
  authorId?: string | null;
  authorDetachedReason?: "account_deleted" | null;
  parentCommentId?: string | null;
  createdAt: string;
  updatedAt: string;
  targetPath?: string | null;
  targetArtifactRunId: string | null;
  targetArtifactPhase: string | null;
  pageSlug?: string | null;
  scope?: "page" | "shared";
  /** The passage of a Markdown document the comment sits on; null for a pin on a page. */
  anchorQuote?: string | null;
  anchorPrefix?: string | null;
  anchorSuffix?: string | null;
}

export interface CreateCommentRequest {
  sessionId?: string | null | undefined;
  /** The server stores `index` when omitted. */
  stepId?: string | undefined;
  text: string;
  nodeId?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  viewport?: CommentViewport | undefined;
  artifactVersion?: number | undefined;
  author?: string | undefined;
  parentCommentId?: string | null | undefined;
  targetPath?: string | null | undefined;
  targetArtifactRunId?: string | null | undefined;
  targetArtifactPhase?: string | null | undefined;
  pageSlug?: string | undefined;
  scope?: "page" | "shared" | undefined;
  anchorQuote?: string | undefined;
  anchorPrefix?: string | undefined;
  anchorSuffix?: string | undefined;
}

export interface UpdateCommentRequest {
  text?: string;
  status?: CommentStatus;
}

export interface ServerTask {
  chatCount?: number;
  primaryChatId?: string | null;
  stage?: string;
  id: string;
  title: string | null;
  brief: string;
  status: TaskStatus;
  /** Why the server put the task On hold: "billing" waits for a plan and Start task. */
  holdReason?: TaskHoldReason | null;
  source?: "agent" | "human";
  createdAt: string;
  updatedAt: string;
  /** Most recent task/message/run activity. Present on `/tasks` list responses. */
  lastActivityAt?: string | null;
  createdBy?: string | null;
  creatorName?: string | null;
  /** Nullable for legacy pre-052 tasks (FINAL-PLAN §2.3 #2). UI falls back to Inbox. */
  projectId?: string | null;
  latestRun?: {
    id: string;
    status: RunStatus;
    startedAt: string | null;
    endedAt: string | null;
    parentRunId: string | null;
    revisionFeedback?: string | null;
  } | null;
  agentSession?: {
    id: string;
    status: AgentSessionStatus;
    provider: AgentProvider;
    updatedAt: string;
    lastMessageAt: string | null;
  } | null;
  artifactRunId?: string | null;
  artifactPhase?: string | null;
  hasVariations?: boolean;
  hasMultiPage?: boolean;
  commentRunId?: string | null;
  thumbnailUrl?: string | null;
  previewCapturedAt?: string | null;
  previewStatus?: "ready" | "blank" | "failed" | null;
  previewSource?: "screenshot" | "collage" | "generated" | null;
  previewContentKinds?: string[];
  lastGoodThumbnailUrl?: string | null;
  /** Distinct human participants (message/comment authors), excluding the requester. */
  participants?: ChatParticipant[];
  /** Current authenticated user's explicit or participation-derived task follow state. */
  notificationFollowing?: boolean;
  /** Whether the caller starred this chat; absent on responses that do not decorate stars. */
  pinned?: boolean;
  /** When the requester last acknowledged this chat; absent means never. */
  readActivityAt?: string | null;
  /** When the chat last held something new to read; drives the unread marker. */
  contentAt?: string | null;
  /** Newest message in the chat, trimmed to one line for list previews. */
  lastMessage?: string | null;
  lastMessageRole?: string | null;
  lastMessageAuthorName?: string | null;
  lastMessageAuthorAvatarUrl?: string | null;
  externalOrigin?: { clientLabel: string } | null;
  /** The client's team name, for a Marketplace talent's chat in a client project. */
  clientName?: string | null;
  /** The person this task is assigned to (`POST /teammate-tasks`); absent on agent-only tasks. */
  assignedTo?: string | null;
  assignee?: TaskPerson | null;
  /** The task's creator as a person, so an assignee sees who the task is from. */
  createdByUser?: TaskPerson | null;
}

/** A person on an assigned task: its assignee or its creator. */
export interface TaskPerson {
  id: string;
  name: string | null;
  avatarUrl: string | null;
  /** The person's job title (`users.job_title`); only the task detail carries it. */
  jobTitle?: string | null | undefined;
}

export interface CreateTaskRequest {
  title?: string | null;
  brief?: string;
  /** Binds the new task to a project. Omitted = lands in the team's auto-Inbox. */
  projectId?: string | null;
}

// ---------------------------------------------------------------------------
// Multi-format exports (Feature 07)
// ---------------------------------------------------------------------------

/**
 * Formats the UI knows about. Subset of the DB CHECK in migration 061.
 * Matches the worker-side `EXPORT_FORMATS` exactly — see worker types for
 * the read-only / editable PPTX rationale.
 */
export const EXPORT_FORMATS = [
  "zip",
  "pdf",
  "pptx_screens",
  "pptx_editable",
  "standalone_html",
  "claude_code_handoff",
  "canva",
] as const;

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export type ExportStatus = "queued" | "rendering" | "done" | "failed";

export interface ExportOptions {
  size?: "a4" | "letter";
  orientation?: "portrait" | "landscape";
  filename?: string;
}

export interface ExportResponse {
  exportId: string;
  status: ExportStatus;
  format: ExportFormat;
  downloadUrl: string | null;
  sizeBytes: number | null;
  expiresAt: string | null;
  error: string | null;
  cached: boolean;
  metadata: Record<string, unknown>;
}
