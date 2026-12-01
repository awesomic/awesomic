import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const CHAT_CONTEXT_LOGICAL_DIRECTORY = ".context";
export const CHAT_CONTEXT_STORE_DIRECTORY = ".somic-chat-contexts";
export const CHAT_CONTEXT_SLUG_MAX_LENGTH = 48;

const PROJECT_WORKSPACES_DIRECTORY = "projects";
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHAT_CONTEXT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

interface ExternalChatContextPaths {
  artifactsRoot: string;
  projectRoot: string;
  storeRoot: string;
  storeProjectRoot: string;
  contextRoot: string;
  legacyContextRoot: string;
}

export function assertChatContextSlug(slug: string): void {
  if (slug.length > CHAT_CONTEXT_SLUG_MAX_LENGTH || !CHAT_CONTEXT_SLUG_PATTERN.test(slug) || slug.includes("--")) {
    throw new Error("invalid chat context slug");
  }
}

export function resolveExternalChatContextPaths(
  cwdPath: string,
  projectId: string,
  slug: string,
): ExternalChatContextPaths {
  assertChatContextSlug(slug);
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("invalid chat context project id");
  }

  const projectRoot = resolve(cwdPath);
  if (basename(projectRoot) !== projectId) {
    throw new Error("chat context project workspace identity does not match the durable project id");
  }
  const projectsRoot = dirname(projectRoot);
  if (basename(projectsRoot) !== PROJECT_WORKSPACES_DIRECTORY) {
    throw new Error("chat context requires a canonical project workspace");
  }

  const artifactsRoot = dirname(projectsRoot);
  const storeRoot = join(artifactsRoot, CHAT_CONTEXT_STORE_DIRECTORY);
  const storeProjectRoot = join(storeRoot, projectId);
  const contextRoot = join(storeProjectRoot, slug);
  const legacyContextRoot = join(projectRoot, CHAT_CONTEXT_LOGICAL_DIRECTORY, slug);
  assertSingleChild(storeRoot, storeProjectRoot, "chat context project store escaped its parent");
  assertSingleChild(storeProjectRoot, contextRoot, "chat context root escaped its project store");
  assertSingleChild(
    join(projectRoot, CHAT_CONTEXT_LOGICAL_DIRECTORY),
    legacyContextRoot,
    "legacy chat context root escaped its parent",
  );
  if (!relative(projectRoot, contextRoot).startsWith("..") || isPathInside(contextRoot, projectRoot)) {
    throw new Error("physical chat context root must be outside the canonical project workspace");
  }

  return {
    artifactsRoot,
    projectRoot,
    storeRoot,
    storeProjectRoot,
    contextRoot,
    legacyContextRoot,
  };
}

export function resolveExternalChatContextRoot(cwdPath: string, projectId: string, slug: string): string {
  return resolveExternalChatContextPaths(cwdPath, projectId, slug).contextRoot;
}

export function resolveExternalChatContextRootFromWorkspace(cwdPath: string, slug: string): string {
  const projectId = basename(resolve(cwdPath));
  return resolveExternalChatContextRoot(cwdPath, projectId, slug);
}

export function assertExternalChatContextRoot(
  cwdPath: string,
  chatContextRoot: string,
): {
  projectId: string;
  slug: string;
} {
  const contextRoot = resolve(chatContextRoot);
  const slug = basename(contextRoot);
  const projectId = basename(resolve(cwdPath));
  if (resolveExternalChatContextRoot(cwdPath, projectId, slug) !== contextRoot) {
    throw new Error("chat context root is outside the chat context store");
  }
  return { projectId, slug };
}

function assertSingleChild(parent: string, child: string, message: string): void {
  const rel = relative(parent, child);
  if (!rel || rel.includes("/") || rel.includes("\\") || isAbsolute(rel) || rel === "." || rel === "..") {
    throw new Error(message);
  }
}

function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
