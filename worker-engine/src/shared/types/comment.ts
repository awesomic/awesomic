/**
 * Element comment types for artifact feedback.
 */

export type CommentStatus = "open" | "in_progress" | "resolved";

export type CommentTaskStatus = "pending" | "queued" | "running" | "done" | "failed";

export type CommentViewport = "desktop" | "tablet" | "mobile";

/**
 * Scope of a comment for multi-page sites.
 * - "page": applies only to the page identified by page_slug
 * - "shared": applies to shared elements (nav/footer/design tokens) across all pages
 */
export type CommentScope = "page" | "shared";

export interface ElementComment {
  id: string;
  run_id: string;
  step_id: string;
  artifact_version: number;
  node_id: string | null;
  x: number | null;
  y: number | null;
  text: string;
  status: CommentStatus;
  viewport: CommentViewport;
  author: string | null;
  created_at: Date;
  resolved_at: Date | null;
  /** The specific variant the user was viewing when the comment was drawn. */
  target_artifact_run_id: string | null;
  target_artifact_phase: string | null;
  /** Which page this comment applies to (default "index" for single-page runs). */
  page_slug: string;
  /** Page-scoped edit vs shared elements affecting all pages. */
  scope: CommentScope;
}

export interface CommentTask {
  id: string;
  comment_id: string;
  run_id: string | null;
  assigned_role: string;
  status: CommentTaskStatus;
  created_at: Date;
  completed_at: Date | null;
}
