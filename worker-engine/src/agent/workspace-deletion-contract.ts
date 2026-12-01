import { isValidUUID } from "@/shared/validation.ts";
import { normalizeWorkspaceEventPath } from "./workspace.ts";

export const WORKSPACE_DELETE_AUTHORITY_METADATA_KEY = "workspace_delete_authority";

export const WORKSPACE_DELETE_AUTHORITY = {
  user: "user",
  workspaceScan: "workspace_scan",
} as const;

export type WorkspaceDeleteAuthority = (typeof WORKSPACE_DELETE_AUTHORITY)[keyof typeof WORKSPACE_DELETE_AUTHORITY];

export const WORKSPACE_SYNC_SOURCE_KINDS = ["agent_write", "user_edit", "checkpoint_restore", "legacy_import"] as const;

export type WorkspaceSyncSourceKind = (typeof WORKSPACE_SYNC_SOURCE_KINDS)[number];

export interface WorkspaceSyncOrigin {
  sourceKind: WorkspaceSyncSourceKind;
  taskId: string;
  sessionId: string | null;
  sourcePath: string;
}

export function readWorkspaceDeleteAuthority(metadata: unknown): WorkspaceDeleteAuthority | null {
  const parsed = readMetadata(metadata);
  if (!parsed || typeof parsed !== "object") return null;
  const authority = (parsed as Record<string, unknown>)[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY];
  return authority === WORKSPACE_DELETE_AUTHORITY.user || authority === WORKSPACE_DELETE_AUTHORITY.workspaceScan
    ? authority
    : null;
}

export function readWorkspaceSyncOrigin(metadata: unknown): WorkspaceSyncOrigin | null {
  const parsed = readMetadata(metadata);
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const sourceKind = record.source_kind;
  const taskId = record.task_id;
  const sessionId = record.session_id;
  const sourcePath = record.source_path;
  if (
    !isWorkspaceSyncSourceKind(sourceKind) ||
    typeof taskId !== "string" ||
    !isValidUUID(taskId) ||
    (sessionId !== undefined && (typeof sessionId !== "string" || !isValidUUID(sessionId))) ||
    typeof sourcePath !== "string" ||
    sourcePath !== sourcePath.trim() ||
    sourcePath.includes("\\") ||
    normalizeWorkspaceEventPath("/workspace", sourcePath) !== sourcePath
  ) {
    return null;
  }
  return { sourceKind, taskId, sessionId: sessionId ?? null, sourcePath };
}

function isWorkspaceSyncSourceKind(value: unknown): value is WorkspaceSyncSourceKind {
  return WORKSPACE_SYNC_SOURCE_KINDS.some((sourceKind) => sourceKind === value);
}

function readMetadata(metadata: unknown): unknown {
  return typeof metadata === "string" ? parseMetadata(metadata) : metadata;
}

function parseMetadata(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
