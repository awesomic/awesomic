/**
 * Imports — Feature 08, spec §3.2.
 *
 * Canonical wire shape for the `imports` table + the discriminated payload
 * union per `type`. Concrete payload shapes are shipped only for the import
 * types whose end-to-end UI is live in this PR (`project`, `file_folder`).
 * The remaining types ship a permissive `Record<string, unknown>` placeholder
 * that their respective PRs (Figma, GitHub, Web grab, Skill, Design system)
 * will narrow.
 */

export type ImportType = "figma" | "github" | "web_grab" | "file_folder" | "skill" | "design_system" | "project";

export const IMPORT_TYPES: readonly ImportType[] = [
  "figma",
  "github",
  "web_grab",
  "file_folder",
  "skill",
  "design_system",
  "project",
] as const;

/** Reference to another Awesomic Studio project (Req 6.2). */
export interface ProjectImportPayload {
  project_id: string;
}

/** A file selection from a local code folder (Req 5.1). */
export interface CodeFolderFile {
  path: string;
  size: number;
}

export interface CodeFolderImportPayload {
  files: CodeFolderFile[];
}

/**
 * Server-side payload for a captured web page (Req 4.1, 4.2).
 *
 * Fix-D commit 20: web_grab carries only the URL. The researcher's
 * MANDATORY FIRST ACTION calls `browse_url(captured_url, save_dir:
 * "../reference")` at run start, which writes the rich reference
 * artifacts (screenshot, design tokens, section manifest, clone HTML)
 * under `<run>/reference/{domain}-*`. There are no per-import bytes
 * on disk — drop screenshot_present / scraped_html_present.
 */
export interface WebGrabImportPayload {
  captured_url: string;
}

/** State machine on `imports.status` — see migration 065. */
export type ImportStatus = "pending" | "ready" | "failed";

/**
 * Wire shape returned by `GET /imports` and `POST /imports`. Snake-cased
 * because the API boundary is snake_case (AGENTS.md § Non-negotiable implementation rules); UI converts
 * to camelCase via the shared `request()` transport.
 */
export interface ImportRow {
  id: string;
  task_id: string;
  type: ImportType;
  label: string;
  payload: Record<string, unknown>;
  size_bytes: number;
  status: ImportStatus;
  status_message: string | null;
  created_at: string;
}
