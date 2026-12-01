/** Resolves agent-supplied file paths against the server-selected task workspace. */
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CodedMcpToolError } from "./mcp-tool-error.ts";

/**
 * Two failures share this class but not their owner. A missing
 * `SOMIC_TASK_CWD` is a spawn/configuration defect — the tool cannot work at
 * all this session. Every other rejection is the agent handing over a path
 * confinement refuses. The discriminant is what lets the admin Errors page
 * attribute them separately instead of reading both as one sentence.
 */
export type WorkspacePathErrorCode = Extract<
  CodedMcpToolError["code"],
  "workspace_root_unset" | "workspace_path_rejected"
>;

export class WorkspacePathError extends Error implements CodedMcpToolError {
  readonly code: WorkspacePathErrorCode;

  constructor(message: string, code: WorkspacePathErrorCode = "workspace_path_rejected") {
    super(message);
    this.name = "WorkspacePathError";
    this.code = code;
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isEnoent(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT",
  );
}

async function realOrNearestExistingAncestor(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  const trailing = [basename(path)];
  let parent = dirname(path);
  for (;;) {
    try {
      return join(await realpath(parent), ...trailing);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    const next = dirname(parent);
    if (next === parent) return path;
    trailing.unshift(basename(parent));
    parent = next;
  }
}

/** Resolves an MCP file path inside SOMIC_TASK_CWD, rejecting traversal and symlink escapes. */
export async function resolveWorkspacePath(
  inputPath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new WorkspacePathError(
      'A file path is required. Pass a path relative to your task workspace, e.g. "index.html".',
    );
  }
  const configuredRoot = env.SOMIC_TASK_CWD?.trim();
  if (!configuredRoot) {
    throw new WorkspacePathError("SOMIC_TASK_CWD is required for task-workspace file access.", "workspace_root_unset");
  }
  const workspaceRoot = await realpath(resolve(configuredRoot));
  const lexicalPath = isAbsolute(inputPath) ? resolve(inputPath) : resolve(workspaceRoot, inputPath);
  if (!isInside(workspaceRoot, lexicalPath)) {
    throw new WorkspacePathError(
      `"${inputPath}" is outside your task workspace. Pass a path relative to the workspace root (e.g. "index.html").`,
    );
  }
  const resolvedPath = await realOrNearestExistingAncestor(lexicalPath);
  if (!isInside(workspaceRoot, resolvedPath)) {
    throw new WorkspacePathError(`"${inputPath}" is a symlink that resolves outside your task workspace.`);
  }
  return resolvedPath;
}
