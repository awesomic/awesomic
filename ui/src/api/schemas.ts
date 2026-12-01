/**
 * Valibot runtime schemas for API responses and SSE events.
 *
 * Why: TypeScript interfaces are erased at build time — a backend that silently
 * drops a field or changes an enum value will produce `undefined` deep in a
 * store reducer with no error message. These schemas validate at the boundary
 * (HTTP response, SSE event) so drift fails loudly with an actionable
 * `ApiError({ kind: "schema_mismatch", issues })` or a log.warn + user toast
 * (see AGENTS.md § Conditional gotchas on shallow typeguard traps and §7 no-silent-fallback).
 *
 * Shapes mirror `./types.ts` and related consumer interfaces. Keys are camelCase:
 * the api/client.ts `request()` converts snake_case wire payloads via
 * `snakeToCamel` BEFORE schema validation, so schemas validate the post-conversion
 * shape the rest of the UI consumes. Enums use `v.picklist` so adding a new
 * backend value produces a validation error, not silent acceptance.
 */

import * as v from "valibot";
import { AgentProviderSchema, AgentSessionStatusSchema } from "./agent-session";

// ---------------------------------------------------------------------------
// Enums (keep in sync with ./types.ts)
// ---------------------------------------------------------------------------

export const RunStatusSchema = v.picklist([
  "accepted",
  "queued",
  "running",
  "compacting",
  // Pipeline-pause states kept in sync with backend migrations 029, 035, 052:
  // `professional_lp` v1 pauses at `awaiting_direction` after design_direction,
  // and the variant flow pauses at `waiting_selection`. Dropping either lets
  // Valibot reject a DB-valid status → task vanishes from the UI silently.
  "awaiting_direction",
  "waiting_selection",
  "waiting_review",
  "completed",
  "failed",
]);

export const EventTypeSchema = v.picklist(["lifecycle", "step", "tool", "artifact", "error", "text", "sub_agent"]);

/** Every reason the server puts a task On hold; the worker's `tasks.hold_reason` CHECK names the same. */
export const TASK_HOLD_REASONS = ["billing"] as const;
export type TaskHoldReason = (typeof TASK_HOLD_REASONS)[number];
/** The worker's `BILLING_HOLD_CONFLICT_MESSAGE`, word for word (parity-tested worker-side). */
export const BILLING_HOLD_CONFLICT_MESSAGE = "This task is waiting for a plan. Start it once your plan is active.";

export const TaskStatusSchema = v.picklist([
  "draft",
  "running",
  "review",
  "awaiting_direction",
  "waiting_selection",
  "completed",
  "failed",
  // A person parked the task on My Tasks (migration 315).
  "on_hold",
]);

export const CommentStatusSchema = v.picklist(["open", "in_progress", "resolved"]);

export const CommentViewportSchema = v.picklist(["desktop", "tablet", "mobile"]);

export const ManifestPageStatusSchema = v.picklist(["ready", "missing"]);

export const ManifestSlideStatusSchema = v.picklist(["ready", "pending", "missing"]);

export const ArtifactTypeSchema = v.picklist(["landing_page", "site", "presentation"]);

export const PresentationAspectRatioSchema = v.picklist(["16:9", "9:16"]);

// ---------------------------------------------------------------------------
// Core entities
// ---------------------------------------------------------------------------

export const RunSchema = v.object({
  id: v.string(),
  taskId: v.string(),
  status: RunStatusSchema,
  sessionId: v.string(),
  startedAt: v.nullable(v.string()),
  endedAt: v.nullable(v.string()),
  error: v.nullable(v.string()),
  parentRunId: v.nullable(v.string()),
  revisionFeedback: v.nullable(v.string()),
});

/**
 * Distinct human participant in a chat (message/comment author). Shared by the
 * `/tasks` payload (below) and the sidebar-navigation chat schema so the wire
 * shape stays defined once. Mirrors `ChatParticipant` in types.ts.
 */
export const ChatParticipantSchema = v.object({
  userId: v.string(),
  name: v.nullable(v.string()),
  email: v.string(),
  avatarUrl: v.nullable(v.string()),
});

/**
 * Task shape returned by `/tasks` endpoints. Matches `ServerTask` in types.ts.
 * `latestRun` is a narrow subset of Run — not the full Run schema.
 */
/** A person on an assigned task (assignee or creator). Older workers omit the whole object. */
export const TaskPersonSchema = v.object({
  id: v.string(),
  name: v.optional(v.nullable(v.string()), null),
  avatarUrl: v.optional(v.nullable(v.string()), null),
  jobTitle: v.optional(v.nullable(v.string())),
});

export const TaskSchema = v.object({
  chatCount: v.optional(v.number()),
  primaryChatId: v.optional(v.nullable(v.string())),
  stage: v.optional(v.string()),
  id: v.string(),
  title: v.nullable(v.string()),
  brief: v.string(),
  status: TaskStatusSchema,
  /** Why the server put the task On hold: "billing" waits for a plan and Start task. */
  holdReason: v.optional(v.nullable(v.picklist(TASK_HOLD_REASONS)), null),
  source: v.optional(v.picklist(["agent", "human"]), "agent"),
  createdAt: v.string(),
  updatedAt: v.string(),
  lastActivityAt: v.optional(v.nullable(v.string())),
  createdBy: v.optional(v.nullable(v.string())),
  creatorName: v.optional(v.nullable(v.string())),
  latestRun: v.optional(
    v.nullable(
      v.object({
        id: v.string(),
        status: RunStatusSchema,
        startedAt: v.nullable(v.string()),
        endedAt: v.nullable(v.string()),
        parentRunId: v.nullable(v.string()),
        revisionFeedback: v.optional(v.nullable(v.string())),
      }),
    ),
  ),
  agentSession: v.optional(
    v.nullable(
      v.object({
        id: v.string(),
        status: AgentSessionStatusSchema,
        provider: AgentProviderSchema,
        updatedAt: v.string(),
        lastMessageAt: v.nullable(v.string()),
      }),
    ),
  ),
  artifactRunId: v.optional(v.nullable(v.string())),
  artifactPhase: v.optional(v.nullable(v.string())),
  hasVariations: v.optional(v.boolean()),
  hasMultiPage: v.optional(v.boolean()),
  commentRunId: v.optional(v.nullable(v.string())),
  thumbnailUrl: v.optional(v.nullable(v.string())),
  previewCapturedAt: v.optional(v.nullable(v.string())),
  previewStatus: v.optional(v.nullable(v.picklist(["ready", "blank", "failed"]))),
  previewSource: v.optional(v.nullable(v.picklist(["screenshot", "collage", "generated"]))),
  previewContentKinds: v.optional(v.array(v.string()), []),
  lastGoodThumbnailUrl: v.optional(v.nullable(v.string())),
  participants: v.optional(v.array(ChatParticipantSchema), []),
  notificationFollowing: v.optional(v.boolean(), false),
  /** Whether the caller starred this chat. Only project and task lists decorate it. */
  pinned: v.optional(v.boolean()),
  readActivityAt: v.optional(v.nullable(v.string())),
  contentAt: v.optional(v.nullable(v.string())),
  lastMessage: v.optional(v.nullable(v.string())),
  lastMessageRole: v.optional(v.nullable(v.string())),
  lastMessageAuthorName: v.optional(v.nullable(v.string())),
  lastMessageAuthorAvatarUrl: v.optional(v.nullable(v.string())),
  externalOrigin: v.optional(
    v.nullable(
      v.object({
        clientLabel: v.string(),
      }),
    ),
    null,
  ),
  // The client's team name, for a Marketplace talent's chat in a client project.
  clientName: v.optional(v.nullable(v.string()), null),
  // Nullable for legacy pre-052 tasks (FINAL-PLAN §2.3 #2). Optional at the
  // wire because the field only lands once migration 056 backfills — before
  // that, backend responses omit it and `undefined` must validate.
  projectId: v.optional(v.nullable(v.string())),
  assignedTo: v.optional(v.nullable(v.string())),
  assignee: v.optional(v.nullable(TaskPersonSchema)),
  createdByUser: v.optional(v.nullable(TaskPersonSchema)),
});

export const TaskFollowingSchema = v.object({ following: v.boolean() });
export const TaskPinSchema = v.object({ pinned: v.boolean() });

export const TaskListSchema = v.object({
  tasks: v.array(TaskSchema),
  nextCursor: v.optional(v.nullable(v.string())),
  previewBackfillScheduled: v.optional(v.number(), 0),
});

// ---------------------------------------------------------------------------
// Manifest (multi-page + presentations)
// ---------------------------------------------------------------------------

export const ManifestPageSchema = v.object({
  slug: v.string(),
  title: v.string(),
  path: v.string(),
  status: ManifestPageStatusSchema,
});

export const ManifestSlideSchema = v.object({
  index: v.number(),
  title: v.string(),
  path: v.string(),
  status: ManifestSlideStatusSchema,
});

const PresentationFormatSchema = v.picklist(["html", "pptx"]);

export const SiteManifestSchema = v.object({
  runId: v.string(),
  phase: v.nullable(v.string()),
  pages: v.array(ManifestPageSchema),
  artifactType: v.optional(ArtifactTypeSchema),
  slides: v.optional(v.array(ManifestSlideSchema)),
  aspectRatio: v.optional(PresentationAspectRatioSchema),
  expectedSlideCount: v.optional(v.number()),
  /**
   * Server-canonical generation format. Defaults to "html" when omitted (legacy
   * runs predate the field). Drives canvas slide rendering: "pptx" loads
   * slide.json into SlideSpecPreview; "html" loads index.html into iframe.
   */
  presentationFormat: v.optional(PresentationFormatSchema),
});

// ---------------------------------------------------------------------------
// Messages + comments
// ---------------------------------------------------------------------------

export const MessageSchema = v.object({
  id: v.string(),
  runId: v.string(),
  seq: v.number(),
  type: EventTypeSchema,
  payload: v.record(v.string(), v.unknown()),
  createdAt: v.string(),
});

export const CommentSchema = v.object({
  id: v.string(),
  taskId: v.optional(v.nullable(v.string())),
  runId: v.optional(v.nullable(v.string())),
  sessionId: v.optional(v.nullable(v.string())),
  sourceCommentId: v.optional(v.nullable(v.string())),
  sourceRunId: v.optional(v.nullable(v.string())),
  stepId: v.string(),
  text: v.string(),
  status: CommentStatusSchema,
  nodeId: v.nullable(v.string()),
  x: v.nullable(v.number()),
  y: v.nullable(v.number()),
  viewport: CommentViewportSchema,
  artifactVersion: v.nullable(v.number()),
  author: v.nullable(v.string()),
  authorId: v.optional(v.nullable(v.string())),
  authorDetachedReason: v.nullable(v.literal("account_deleted")),
  parentCommentId: v.optional(v.nullable(v.string())),
  createdAt: v.string(),
  updatedAt: v.string(),
  targetPath: v.optional(v.nullable(v.string())),
  targetArtifactRunId: v.nullable(v.string()),
  targetArtifactPhase: v.nullable(v.string()),
  pageSlug: v.optional(v.nullable(v.string())),
  scope: v.optional(v.picklist(["page", "shared"])),
  anchorQuote: v.optional(v.nullable(v.string())),
  anchorPrefix: v.optional(v.nullable(v.string())),
  anchorSuffix: v.optional(v.nullable(v.string())),
});

// ---------------------------------------------------------------------------
// Projects (migration 056)
// ---------------------------------------------------------------------------

export const ProjectCollaboratorSchema = v.object({
  projectId: v.string(),
  userId: v.string(),
  name: v.nullable(v.string()),
  email: v.string(),
  avatarUrl: v.nullable(v.string()),
  role: v.picklist(["owner", "editor", "viewer"]),
  accessReason: v.picklist(["owner", "direct"]),
});

export const ProjectSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  name: v.string(),
  slug: v.string(),
  description: v.nullable(v.string()),
  visibility: v.picklist(["private", "team"]),
  defaultAccess: v.picklist(["view", "edit"]),
  kind: v.picklist(["standard", "inbox"]),
  status: v.picklist(["active", "archived"]),
  coverImagePath: v.nullable(v.string()),
  workspaceModelEnabled: v.boolean(),
  marketplaceProjectId: v.optional(v.nullable(v.string())),
  createdBy: v.nullable(v.string()),
  createdByName: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
  archivedAt: v.nullable(v.string()),
  currentUserRole: v.picklist(["owner", "editor", "viewer"]),
  currentUserCanEdit: v.boolean(),
  isFavorite: v.boolean(),
  collaborators: v.array(ProjectCollaboratorSchema),
});

export const ProjectListSchema = v.object({
  projects: v.array(ProjectSchema),
});

export const ProjectActivityEntrySchema = v.object({
  id: v.string(),
  projectId: v.string(),
  actorUserId: v.nullable(v.string()),
  actorName: v.nullable(v.string()),
  actorEmail: v.nullable(v.string()),
  entityKind: v.picklist(["project", "folder", "file", "share"]),
  entityId: v.nullable(v.string()),
  action: v.picklist([
    "created",
    "renamed",
    "moved",
    "uploaded",
    "updated",
    "deleted",
    "shared",
    "permissionChanged",
    "permission_changed",
  ]),
  summary: v.string(),
  metadata: v.record(v.string(), v.unknown()),
  createdAt: v.string(),
});

export const ProjectStatsSchema = v.object({
  fileCount: v.string(),
  taskCount: v.string(),
  lastUpdated: v.nullable(v.string()),
});

export const CollaboratorListSchema = v.object({
  collaborators: v.array(ProjectCollaboratorSchema),
});

export const ActivityListSchema = v.object({
  activity: v.array(ProjectActivityEntrySchema),
});

export const ProjectGetResponseSchema = v.object({
  project: ProjectSchema,
  stats: ProjectStatsSchema,
  activity: v.array(ProjectActivityEntrySchema),
});

export const ProjectSingleSchema = v.object({ project: ProjectSchema });

export const ProjectMessageSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  authorId: v.nullable(v.string()),
  body: v.string(),
  taskId: v.nullable(v.string()),
  parentMessageId: v.nullable(v.string()),
  metadata: v.record(v.string(), v.unknown()),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const ProjectMessageListSchema = v.object({
  messages: v.array(ProjectMessageSchema),
  nextCursor: v.nullable(v.string()),
});

export const ProjectMessageSingleSchema = v.object({
  message: ProjectMessageSchema,
});

// ---------------------------------------------------------------------------
// Folders (migration 056)
// ---------------------------------------------------------------------------

export const FolderSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  parentFolderId: v.nullable(v.string()),
  name: v.string(),
  description: v.nullable(v.string()),
  sortOrder: v.number(),
  shareToken: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
  deletedAt: v.nullable(v.string()),
});

export const FolderListSchema = v.object({
  folders: v.array(FolderSchema),
});

export const FolderSingleSchema = v.object({
  folder: FolderSchema,
});

// ---------------------------------------------------------------------------
// Imports (Feature 08, migration 062)
// ---------------------------------------------------------------------------

export const ImportTypeSchema = v.picklist([
  "figma",
  "github",
  "web_grab",
  "file_folder",
  "skill",
  "design_system",
  "project",
]);

export const ImportStatusSchema = v.picklist(["pending", "ready", "failed"]);

export const ImportRowSchema = v.object({
  id: v.string(),
  taskId: v.string(),
  type: ImportTypeSchema,
  label: v.string(),
  // payload shape varies by type — concrete shapes only ship for project
  // and file_folder this PR; the schema accepts any object so the UI can
  // store the row verbatim. Components narrow at the consumer site.
  payload: v.record(v.string(), v.unknown()),
  sizeBytes: v.number(),
  status: ImportStatusSchema,
  statusMessage: v.nullable(v.string()),
  createdAt: v.string(),
});

export const ImportListSchema = v.object({
  imports: v.array(ImportRowSchema),
});

export const ImportSingleSchema = v.object({
  import: ImportRowSchema,
});

// ---------------------------------------------------------------------------
// Canvas (migration 056)
// ---------------------------------------------------------------------------

export const CanvasItemKindSchema = v.picklist(["file", "folder", "task_artifact"]);

export const CanvasItemSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  itemKind: CanvasItemKindSchema,
  itemId: v.string(),
  x: v.number(),
  y: v.number(),
  w: v.number(),
  h: v.number(),
  z: v.number(),
  rotation: v.number(),
  locked: v.boolean(),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const CanvasItemListSchema = v.object({
  items: v.array(CanvasItemSchema),
});

export const CanvasItemSingleSchema = v.object({
  item: CanvasItemSchema,
});

// ---------------------------------------------------------------------------
// Inferred types (consumers import from ./types.ts; these are for tests only)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Multi-format exports (Feature 07)
//
// Wire shape from POST /export/{run_id}/{format}. Status enum is pinned to
// the four DB states (migration 061) so backend drift fails loudly at the
// boundary (§4 #16 — shallow typeguard trap).
// ---------------------------------------------------------------------------

export const ExportFormatSchema = v.picklist([
  "zip",
  "pdf",
  "pptx_screens",
  "pptx_editable",
  "standalone_html",
  "claude_code_handoff",
  "canva",
]);

export const ExportStatusSchema = v.picklist(["queued", "rendering", "done", "failed"]);

export const ExportResponseSchema = v.object({
  exportId: v.string(),
  status: ExportStatusSchema,
  format: ExportFormatSchema,
  downloadUrl: v.nullable(v.string()),
  sizeBytes: v.nullable(v.number()),
  expiresAt: v.nullable(v.string()),
  error: v.nullable(v.string()),
  cached: v.boolean(),
  metadata: v.record(v.string(), v.unknown()),
});

export type ExportResponseSchemaType = v.InferOutput<typeof ExportResponseSchema>;

export type RunSchemaType = v.InferOutput<typeof RunSchema>;
export type TaskSchemaType = v.InferOutput<typeof TaskSchema>;
export type SiteManifestSchemaType = v.InferOutput<typeof SiteManifestSchema>;
export type CommentSchemaType = v.InferOutput<typeof CommentSchema>;
