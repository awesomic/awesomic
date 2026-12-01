/**
 * Agent role definitions and configuration contracts.
 * READ-ONLY: Created in Phase 0, imported by all streams.
 */

export type RoleSlug =
  | "agentic"
  | "auto"
  | "researcher"
  | "ux_designer"
  | "ui_designer"
  | "ui_designer_presentations"
  | "ui_designer_presentations_pptx"
  | "content_strategy"
  | "marketer"
  | "graphic_designer"
  | "motion_designer"
  | "quality_checker"
  | "quality_reviewer"
  | "style_planner"
  | "revision_editor"
  | "presentations"
  | "presentations_revision"
  | "design_director"
  | "orchestrator"
  | "template_customizer"
  | "quick_designer"
  | "deck_shell";

export interface McpServerConfig {
  command: string;
  args: string[];
  /**
   * Optional env vars passed to the spawned MCP process. Used for per-run
   * capability scoping — e.g., `project_files` needs PROJECT_FILES_PROJECT_ID
   * / PROJECT_FILES_TEAM_ID / PROJECT_FILES_ACTOR_USER_ID to lock the server
   * to the caller's project. Injected dynamically by the step executor at
   * run start; absent for roles/servers that don't need per-run scope.
   */
  env?: Record<string, string>;
}

export type EffortLevel = "low" | "medium" | "high" | "max";

export interface AgentConfig {
  role: RoleSlug;
  prompt: string;
  allowedTools: string[];
  mcpServers: Record<string, McpServerConfig>;
  permissionMode: "bypassPermissions";
  /** Override model for this role (e.g. "claude-sonnet-4-6"). Defaults to Opus 4.8. */
  model?: string;
  /** Effort level: "low" (fast/cheap), "medium", "high" (default), "max" (Opus only). */
  effort?: EffortLevel;
  /** Per-role max tool-use turns. Defaults to MAX_TOOL_TURNS (10) if not set. */
  maxTurns?: number;
}
