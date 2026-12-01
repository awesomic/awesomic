import type { ProjectFile } from "../api/files";
import { buildAgentSessionFileUrl } from "./agent-session-file-url";
import { DEFAULT_FALLBACK_PHASE } from "./phases";
import { previewTypeForPath } from "./preview-type";

const LEGACY_ARTIFACT_STORAGE_RE = /^[a-f0-9-]{36}\/([^/]+)\/index\.html$/i;
const ENCODED_PATH_SEPARATOR_RE = /%(?:2e|2f|5c|00)/i;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface GeneratedArtifactFullPreviewTarget {
  taskId: string;
  sessionId: string;
  filePath: string;
}

function buildGeneratedArtifactUrl(runId: string, phase: string): string {
  return `/api/artifacts/${runId}/${phase}/index.html`;
}

export function resolveGeneratedArtifactPreviewUrl(file: ProjectFile): string | null {
  if (file.kind !== "generated_artifact") return null;

  // Workspace-native generated files retain validated producing-session
  // provenance. Prefer that root so the Files preview resolves the same
  // sibling assets as the task preview; falling back to the copied file stream
  // would turn relative workspace assets into unprovable /api/ references.
  const workspaceTarget = resolveGeneratedArtifactFullPreviewTarget(file);
  if (workspaceTarget) return buildAgentSessionFileUrl(workspaceTarget.sessionId, workspaceTarget.filePath);

  if (!file.sourceRunId) return null;

  const metadataPhase = typeof file.metadata?.artifactPhase === "string" ? file.metadata.artifactPhase : null;
  const legacyPhase = file.storagePath?.match(LEGACY_ARTIFACT_STORAGE_RE)?.[1] ?? null;
  return buildGeneratedArtifactUrl(file.sourceRunId, metadataPhase ?? legacyPhase ?? DEFAULT_FALLBACK_PHASE);
}

export function resolveGeneratedArtifactFullPreviewPath(file: ProjectFile): string | null {
  if (file.kind !== "generated_artifact") return null;

  const sourcePath = typeof file.metadata?.sourcePath === "string" ? file.metadata.sourcePath : null;
  const currentWorkspacePath = normalizeGeneratedPreviewPath(sourcePath);
  if (currentWorkspacePath) return currentWorkspacePath;

  if (!file.sourceRunId || !file.sourceTaskId) return null;
  const storageParts = file.storagePath?.trim().split("/") ?? [];
  if (storageParts.length < 3 || storageParts[0] !== file.sourceRunId) return null;
  return normalizeGeneratedPreviewPath(storageParts.slice(2).join("/"));
}

export function resolveGeneratedArtifactFullPreviewTarget(
  file: ProjectFile,
): GeneratedArtifactFullPreviewTarget | null {
  const sessionId = typeof file.metadata?.sessionId === "string" ? file.metadata.sessionId.trim() : "";
  if (!SESSION_ID_RE.test(sessionId)) return null;

  const hasCurrentTask = typeof file.metadata?.taskId === "string";
  const hasCurrentPath = typeof file.metadata?.sourcePath === "string";
  if (hasCurrentTask || hasCurrentPath) {
    const taskId = typeof file.metadata?.taskId === "string" ? file.metadata.taskId.trim() : "";
    const filePath = normalizeGeneratedPreviewPath(
      typeof file.metadata?.sourcePath === "string" ? file.metadata.sourcePath : null,
    );
    return taskId && filePath ? { taskId, sessionId, filePath } : null;
  }

  const taskId = file.sourceTaskId?.trim() ?? "";
  const filePath = resolveGeneratedArtifactFullPreviewPath(file);
  return taskId && filePath ? { taskId, sessionId, filePath } : null;
}

function normalizeGeneratedPreviewPath(value: string | null): string | null {
  const path = value?.trim() ?? "";
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    hasControlCharacter(path) ||
    ENCODED_PATH_SEPARATOR_RE.test(path)
  ) {
    return null;
  }

  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return previewTypeForPath(path) === "none" ? null : path;
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127;
  });
}
