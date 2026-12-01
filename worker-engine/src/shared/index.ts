/**
 * Shared types and contracts barrel export.
 * READ-ONLY: Created in Phase 0, imported by all Phase 1+ streams.
 */

// Artifact paths
export { ARTIFACT_PATHS } from "./artifact-paths.ts";
export type { WorkerConfig } from "./config.ts";
// Config
export { loadConfig, loadConfigSafe } from "./config.ts";
// Errors
export {
  AgentTurnAdmissionStartingError,
  ConflictError,
  DatabaseError,
  ExternalServiceError,
  ForbiddenError,
  GalleryFreezeRejectedError,
  IdempotencyConflictError,
  MaxRetriesExceededError,
  NotFoundError,
  RedisError,
  StepTimeoutError,
  UnauthorizedError,
  UnknownRoleError,
  ValidationError,
  WorkerError,
} from "./errors.ts";
export { extractLocalAssetRefs } from "./html-asset-refs.ts";
export type { Logger } from "./logger.ts";
// Logger
export { createLogger } from "./logger.ts";
export type { TaskDisplayStatus } from "./message-status.ts";
export { TASK_DISPLAY_STATUS } from "./message-status.ts";
// Types
export type {
  AgentConfig,
  EffortLevel,
  McpServerConfig,
  RoleSlug,
} from "./types/agent.ts";
export type {
  CommentScope,
  CommentStatus,
  CommentTask,
  CommentTaskStatus,
  CommentViewport,
  ElementComment,
} from "./types/comment.ts";
export type {
  EventEnvelope,
  EventType,
  RunEvent,
} from "./types/events.ts";
export type {
  Run,
  RunConfig,
  RunStatus,
} from "./types/run.ts";
export { RUN_STATUS } from "./types/run.ts";
export type {
  ArtifactType,
  NavigationSpec,
  PageSlug,
  PageSpec,
  PresentationAspectRatio,
  PresentationFormat,
  PresentationManifestSlide,
  SiteBrief,
  SiteManifest,
  SiteManifestPage,
} from "./types/site-brief.ts";
export {
  DEFAULT_PAGE_SLUG,
  isValidPageSlug,
  MAX_PAGES_PER_SITE,
  normalizePageSlug,
  PAGE_SLUG_PATTERN,
  validateSiteBrief,
} from "./types/site-brief.ts";
export type {
  AspectRatio,
  ImageStyle,
} from "./types/tools.ts";
// Validation
export { isValidUUID } from "./validation.ts";
