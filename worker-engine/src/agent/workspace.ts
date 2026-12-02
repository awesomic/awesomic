/**
 * Workspace lifecycle for the v2 agent loop.
 *
 * Two concerns:
 *   * Seed the task's cwd — copy brief / design.md / references / imports
 *     into `artifacts/{taskId}/` so the model sees them as regular files.
 *     Read/Write/Edit/Glob/Grep work natively; no MCP wrapper required.
 *   * Watch the cwd — emit a `file_write` event for every meaningful FS
 *     change. The UI subscribes to these events to live-update the
 *     iframe (`index.html`) and the files panel. Recursive native watch
 *     with a debounce window collapses bursts (a Write followed by an
 *     Edit on the same file fires one event, not two).
 *
 * The watcher uses Node's `fs.watch({ recursive: true })`. It is best-
 * effort by design — losing one event is recoverable because the next
 * Read/snapshot reconciles. We never block the agent loop on watch
 * failures.
 *
 * Ignore policy:
 *   * User-owned dot paths, dependencies, and caches travel unless the project's
 *     `somic.runtime.json` `ignore` list excludes them.
 *   * Caller can override via `options.ignore`.
 */

import { createHash } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { closeSync, constants as fsConstants, fstatSync, openSync, watch } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { parseWorkspaceModelEnabled } from "@/projects/workspace-model-flag.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { ConflictError, DatabaseError } from "@/shared/errors.ts";
import type { FileWritePayload } from "@/shared/types/events.ts";
import {
  allocateTaskChatContext,
  type ChatContextInitializationDeps,
  ensureTaskChatContextInitialized,
  openInitializedChatContextFd,
  resolveChatContextRoot,
} from "./chat-context.ts";
import {
  clearDirectoryContents,
  DIRECTORY_OPEN_FLAGS,
  type DirectoryIdentity,
  ensureDirectoryPathAt,
  isDirectoryFdTemporaryName,
  listDirectoryNamesAt,
  openDirectoryPathAt,
  openEnumeratedDirectoryChildFd,
  readFileAtBounded,
  readFileAtBoundedResult,
  statEnumeratedRegularFileAt,
  writeFileAt,
  writeFileExclusiveAt,
} from "./directory-fd.ts";
import {
  isProjectFileSeedSource,
  PROJECT_FILE_GENERATED_ARTIFACTS_WORKSPACE_BUCKET,
  PROJECT_FILE_REFERENCES_WORKSPACE_BUCKET,
  PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET,
} from "./prompt-attachments.ts";
import { installWorkspaceCapabilities, refreshWorkspaceCapabilitiesAtFd } from "./subagents/bootstrap.ts";
import {
  matchesWorkspaceIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";
import {
  resolveWorkspacePlatformFilePath,
  WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
  WORKSPACE_PROVIDER_CAPABILITY_ROOTS,
  WORKSPACE_SEED_MANIFEST_FILE,
} from "./workspace-platform-files.ts";
import { isInternalWorkspaceSeedPath } from "./workspace-seed-paths.ts";

export interface WorkspaceSeedInput {
  taskId: string;
  /** Already-resolved canonical workspace path for this claimed turn. */
  cwdPath?: string;
  /** Flag-enabled chat-private platform root. Cwd remains cwdPath. */
  chatContextRoot?: string;
  /** Server-derived canonical project cwd authority; never sourced from request input. */
  descriptorBoundCwd?: boolean;
  /** Test-only race injection after retaining the canonical cwd descriptor. */
  beforeDescriptorSeedForTest?: () => Promise<void>;
  /** Already-retained server-derived project cwd. The caller retains ownership. */
  retainedDescriptorCwdFd?: number;
  /** Absolute path to the artifacts root. Defaults to <cwd>/artifacts. */
  artifactsRoot?: string;
  /** Plain-text task brief written to `brief.md` only for legacy task workspaces. */
  taskBrief?: string;
  /** Concatenated team/project/folder design.md chain. Written only for legacy task workspaces. */
  designMd?: string;
  /** Optional already-filtered seed files, relative to cwd. */
  files?: WorkspaceSeedFile[];
  /** Optional user-created skill handbooks to materialize for Claude/Codex. */
  skills?: WorkspaceSkillSeed[];
  /**
   * Trusted host context already materialized by the DB-backed seed state
   * machine. This is descriptive manifest data only; workspace-seed.json is
   * never an authorization source.
   */
  hostContextProvenance?: WorkspaceSeedProvenance[];
  /** The seed budget filled, so project files too large for what was left are not listed in the manifest. */
  projectFilesTruncated?: boolean;
}

export interface WorkspaceSeedFile {
  path: string;
  source: string;
  mimeType?: string;
  content?: string | Uint8Array;
  size?: number;
  checksumSha256?: string;
  skippedReason?: string;
}

/** Directory contract advertised to every fresh agent workspace. */
export const WORKSPACE_PROMISED_DIRECTORIES = [
  ARTIFACT_PATHS.IMAGES_DIR,
  ARTIFACT_PATHS.VIDEOS_DIR,
  "references",
  PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET,
  PROJECT_FILE_GENERATED_ARTIFACTS_WORKSPACE_BUCKET,
  PROJECT_FILE_REFERENCES_WORKSPACE_BUCKET,
  "imports",
] as const;

export interface WorkspaceSkillSeed {
  slug: string;
  files: Array<{ path: string; content: string }>;
  source: string;
}

export interface WorkspaceSeedProvenance {
  path: string;
  source: string;
  size: number;
  mimeType: string;
  checksumSha256?: string;
  skippedReason?: string;
}

export interface WorkspacePromptContext {
  taskBrief: string;
  designMd: string;
}

export interface SeededWorkspace {
  /** Absolute path to the task workspace (cwd for the agent). */
  cwdPath: string;
  /** Relative paths of files seeded by this call (may be empty on resume). */
  seededFiles: string[];
  /** All seed candidates written to workspace-seed.json, including skipped files. */
  provenance: WorkspaceSeedProvenance[];
  /** Chat-private context injected into the provider prompt instead of root files. */
  workspacePromptContext?: WorkspacePromptContext;
}

const WORKSPACE_SEED_EXISTING_MAX_BYTES = 64 * 1024 * 1024;

/** Legacy task workspaces still contain provider credentials and seed context. */
function isLegacyTaskPrivatePath(relPath: string): boolean {
  const root = relPath.split(/[/\\]+/, 1)[0] ?? "";
  return (
    root === ".studio" ||
    root === ".somic" ||
    root === ".somic-provider-state" ||
    root.startsWith(".somic-pull-") ||
    root.startsWith(".somic-thin-")
  );
}

/**
 * A legacy task folder is its own capability root: every turn Studio rewrites the
 * provider capability trees and the seed manifest at its top (`seedWorkspaceAt`).
 * Those are Studio's files, not the user's, so Files, the watcher and artifact
 * discovery skip them. A user's dot paths anywhere else keep syncing. Path-only
 * row validation (`normalizeWorkspaceEventPath`) keeps the narrower private set:
 * it also judges project-workspace rows, where `.claude/skills` is user content.
 */
function isLegacyTaskStudioPath(relPath: string): boolean {
  return (
    isLegacyTaskPrivatePath(relPath) ||
    relPath === WORKSPACE_SEED_MANIFEST_FILE ||
    WORKSPACE_PROVIDER_CAPABILITY_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`))
  );
}

function isLegacyTaskWorkspace(cwdPath: string): boolean {
  return basename(dirname(resolve(cwdPath))) !== "projects";
}
export function normalizeWorkspaceEventPath(cwdPath: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const root = resolve(cwdPath);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(root, abs);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return null;

  const normalized = rel.split(sep).join("/");
  return isIgnoredWorkspacePath(normalized) || (isLegacyTaskWorkspace(cwdPath) && isLegacyTaskPrivatePath(normalized))
    ? null
    : normalized;
}

/**
 * Project files are included unless the project's own `ignore` list excludes
 * them. Platform files are materialized outside the project tree.
 *
 * `projectIgnore` is the project's own `ignore` list from `somic.runtime.json`
 * (`workspace-ignore-rules.ts`). Technology knowledge belongs in skills and in
 * the project's own list, never in this file.
 */
export function isIgnoredWorkspacePath(
  relPath: string,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
  /** The path itself is a folder; only a folder-only (`name/`) project entry cares. */
  isDirectory = false,
): boolean {
  if (!relPath || relPath === ".") return true;
  return matchesWorkspaceIgnoreRules(relPath, projectIgnore, isDirectory);
}

/** True when the chat's seed manifest already records exactly these files. */
function seedManifestUnchanged(contextFd: number, record: object): boolean {
  try {
    const existing = readFileAtBounded(contextFd, WORKSPACE_SEED_MANIFEST_FILE, WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES);
    if (!existing) return false;
    const { seededAt, ...rest } = JSON.parse(existing.toString("utf-8")) as Record<string, unknown>;
    return typeof seededAt === "string" && JSON.stringify(rest) === JSON.stringify(record);
  } catch {
    return false;
  }
}

export function resolveTaskWorkspacePath(taskId: string, artifactsRoot?: string): string {
  const root = resolve(artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  return join(root, taskId);
}

/** Canonical shared workspace root for every chat in one enabled project. */
export function resolveProjectWorkspacePath(projectId: string, artifactsRoot?: string): string {
  const root = resolve(artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  return join(root, "projects", projectId);
}

export type ClaimedWorkspaceMode = "task" | "project";

/** Does this claimed session cwd name its project's canonical tree? Never throws. */
export function isClaimedProjectWorkspace(projectId: string | null, cwdPath: string): boolean {
  const cwd = resolve(cwdPath);
  return Boolean(projectId && basename(dirname(cwd)) === "projects" && basename(cwd) === projectId);
}

/**
 * Treats the already-claimed cwd as the durable workspace-mode snapshot for a
 * queued turn. The project rollout flag may change after enqueue, but the
 * worker must keep using the root atomically persisted on agent_sessions.
 */
export function resolveClaimedWorkspaceMode(
  taskId: string,
  projectId: string | null,
  cwdPath: string,
): ClaimedWorkspaceMode {
  if (isClaimedProjectWorkspace(projectId, cwdPath)) return "project";
  if (basename(resolve(cwdPath)) === taskId) return "task";
  throw new ConflictError("The saved agent workspace no longer matches this task's project; start a new agent session");
}

interface WorkspacePathTaskRow {
  project_id: string | null;
  title?: string;
  workspace_model_enabled: unknown;
}

interface ExistingChatContextRow {
  project_id: string | null;
  slug: string | null;
  initialized_at: Date | string | null;
}

/**
 * Resolves a task's workspace from the persisted project rollout flag.
 * This is the only turn-start path selector so callers cannot drift from DB.
 */
export async function resolveWorkspacePathForTask(
  pool: Pick<PgPool, "query">,
  taskId: string,
  artifactsRoot?: string,
): Promise<string> {
  const result = await pool.query<WorkspacePathTaskRow>(
    `SELECT t.project_id, p.workspace_model_enabled
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = $1`,
    [taskId],
  );
  const task = result.rows[0];
  if (!task) throw new DatabaseError(`Task ${taskId} missing while resolving workspace`);
  if (task.project_id && parseWorkspaceModelEnabled(task.workspace_model_enabled)) {
    return resolveProjectWorkspacePath(task.project_id, artifactsRoot);
  }
  return resolveTaskWorkspacePath(taskId, artifactsRoot);
}

/**
 * Resolves and initializes the private platform directory for one claimed
 * project workspace. Flag-off and projectless tasks return null without any
 * filesystem changes.
 */
export async function resolveChatContextForTaskWorkspace(
  pool: PgPool,
  taskId: string,
  cwdPath: string,
  initializationDeps: ChatContextInitializationDeps = {},
): Promise<string | null> {
  const result = await pool.query<WorkspacePathTaskRow>(
    `SELECT t.project_id, t.title
       FROM tasks t
      WHERE t.id = $1`,
    [taskId],
  );
  const task = result.rows[0];
  if (!task) throw new DatabaseError(`Task ${taskId} missing while resolving chat context`);
  const workspaceMode = resolveClaimedWorkspaceMode(taskId, task.project_id, cwdPath);
  if (workspaceMode === "task") return null;
  if (!task.project_id) {
    throw new DatabaseError(`Task ${taskId} lost its project after the project workspace was claimed`);
  }

  const allocated = await allocateTaskChatContext(pool, {
    taskId,
    projectId: task.project_id,
    title: task.title ?? "",
  });
  return ensureTaskChatContextInitialized(
    pool,
    {
      taskId,
      projectId: task.project_id,
      slug: allocated.slug,
      cwdPath,
    },
    initializationDeps,
  );
}

/**
 * Resolves an already-initialized chat context without allocating or mutating
 * filesystem state. Read-only consumers use this after loading a durable
 * session whose claimed cwd is the workspace-mode snapshot.
 */
export async function resolveExistingChatContextForTaskWorkspace(
  pool: PgPool,
  taskId: string,
  cwdPath: string,
  options: { requireInitializedProjectContext?: boolean } = {},
): Promise<string | null> {
  const result = await pool.query<ExistingChatContextRow>(
    `SELECT t.project_id, c.slug, c.initialized_at
       FROM tasks t
       LEFT JOIN task_chat_contexts c ON c.task_id = t.id
      WHERE t.id = $1`,
    [taskId],
  );
  const task = result.rows[0];
  if (!task) throw new DatabaseError(`Task ${taskId} missing while resolving existing chat context`);
  if (resolveClaimedWorkspaceMode(taskId, task.project_id, cwdPath) === "task") return null;
  if (!task.slug || !task.initialized_at) {
    if (options.requireInitializedProjectContext) {
      throw new DatabaseError(`Task ${taskId} project chat context is not initialized`);
    }
    return null;
  }
  return resolveChatContextRoot(cwdPath, task.slug);
}

/**
 * Create or open the workspace for a task and seed its durable inputs.
 *
 * Idempotent: re-seeding never overwrites a file that already exists.
 * Existing `index.html`, `images/`, etc. from prior runs stay in place —
 * the agent resumes against the live tree.
 */
export async function seedWorkspace(input: WorkspaceSeedInput): Promise<SeededWorkspace> {
  const cwdPath = input.cwdPath ?? resolveTaskWorkspacePath(input.taskId, input.artifactsRoot);
  if (!input.descriptorBoundCwd) {
    await mkdir(cwdPath, { recursive: true });
    return seedWorkspaceAt(input, cwdPath, null);
  }
  const cwdFd = input.retainedDescriptorCwdFd ?? openCanonicalProjectWorkspaceFd(cwdPath);
  const ownsCwdFd = input.retainedDescriptorCwdFd === undefined;
  try {
    await input.beforeDescriptorSeedForTest?.();
    return await seedWorkspaceAt(input, cwdPath, cwdFd);
  } finally {
    if (ownsCwdFd) closeSync(cwdFd);
  }
}

/**
 * Opens the canonical project root and descriptor-relatively creates the
 * trusted `projects/<projectId>` path when a native project's first turn has
 * not materialized it yet. `openDirectoryPathAt` uses mkdirat/openat with
 * no-follow directory opens, so an existing hostile entry still fails closed.
 */
export function openCanonicalProjectWorkspaceFd(cwdPath: string): number {
  const projectId = basename(cwdPath);
  const projectsPath = dirname(cwdPath);
  if (basename(projectsPath) !== "projects" || !projectId) {
    throw new DatabaseError("Descriptor-bound cwd is not a canonical project workspace path");
  }
  const artifactsFd = openSync(dirname(projectsPath), DIRECTORY_OPEN_FLAGS);
  try {
    return openDirectoryPathAt(artifactsFd, `projects/${projectId}`);
  } finally {
    closeSync(artifactsFd);
  }
}

async function seedWorkspaceAt(
  input: WorkspaceSeedInput,
  cwdPath: string,
  sharedCwdFd: number | null,
): Promise<SeededWorkspace> {
  const seeded: string[] = [];
  const provenance: WorkspaceSeedProvenance[] = [...(input.hostContextProvenance ?? [])];

  if (
    !input.chatContextRoot &&
    input.taskBrief !== undefined &&
    (sharedCwdFd === null ? !(await exists(join(cwdPath, "brief.md"))) : seedLeafAbsent(sharedCwdFd, "brief.md"))
  ) {
    if (sharedCwdFd === null) await writeFile(join(cwdPath, "brief.md"), input.taskBrief, "utf-8");
    else writeFileExclusiveAt(sharedCwdFd, "brief.md", input.taskBrief);
    seeded.push("brief.md");
    provenance.push({
      path: "brief.md",
      source: "task.brief",
      size: Buffer.byteLength(input.taskBrief),
      mimeType: "text/markdown",
    });
  }
  if (
    !input.chatContextRoot &&
    input.designMd !== undefined &&
    (sharedCwdFd === null ? !(await exists(join(cwdPath, "design.md"))) : seedLeafAbsent(sharedCwdFd, "design.md"))
  ) {
    if (sharedCwdFd === null) await writeFile(join(cwdPath, "design.md"), input.designMd, "utf-8");
    else writeFileExclusiveAt(sharedCwdFd, "design.md", input.designMd);
    seeded.push("design.md");
    provenance.push({
      path: "design.md",
      source: "design_md_chain",
      size: Buffer.byteLength(input.designMd),
      mimeType: "text/markdown",
    });
  }

  // Empty bucket dirs the agent expects to write into. Pre-creating them
  // avoids a race on the first Write call where the agent might pass an
  // absolute path that doesn't exist yet.
  for (const dir of WORKSPACE_PROMISED_DIRECTORIES) {
    if (sharedCwdFd === null) await mkdir(join(cwdPath, dir), { recursive: true });
    else ensureDirectoryPathAt(sharedCwdFd, dir);
  }

  await seedWorkspaceCapabilities(input, cwdPath, sharedCwdFd, seeded, provenance);

  // Project-mode reference seeds are Studio-owned context. Keep them in the
  // authenticated external chat root so a user-created `.studio` tree in the
  // project is never claimed by host seeding.
  const externalContextFd = input.chatContextRoot
    ? await openInitializedChatContextFd(cwdPath, input.chatContextRoot)
    : null;
  try {
    for (const file of input.files ?? []) {
      const rel = file.path.replace(/^\/+/, "");
      if (file.skippedReason) {
        provenance.push({
          path: rel || file.path,
          source: file.source,
          size: file.size ?? 0,
          mimeType: file.mimeType ?? detectMime(rel),
          skippedReason: file.skippedReason,
        });
        continue;
      }
      if (file.content === undefined) {
        provenance.push({
          path: rel || file.path,
          source: file.source,
          size: file.size ?? 0,
          mimeType: file.mimeType ?? detectMime(rel),
          skippedReason: "missing_content",
        });
        continue;
      }
      if (!rel || (rel.startsWith(".") && !isInternalWorkspaceSeedPath(rel)) || rel.includes("../")) {
        provenance.push({
          path: rel || file.path,
          source: file.source,
          size: file.size ?? 0,
          mimeType: file.mimeType ?? detectMime(rel),
          skippedReason: "unsafe_relative_path",
        });
        continue;
      }
      const external = externalContextFd !== null && isInternalWorkspaceSeedPath(rel);
      const abs = join(cwdPath, rel);
      const targetFd = external ? externalContextFd : sharedCwdFd;
      const sharedExisting =
        targetFd === null ? null : readFileAtBoundedResult(targetFd, rel, WORKSPACE_SEED_EXISTING_MAX_BYTES);
      if (targetFd === null ? await exists(abs) : sharedExisting?.kind !== "absent") {
        // Re-seeding is invoked before the route knows whether another provider
        // turn is still active. Never mutate its live workspace here. Project-file
        // inputs still belong in the fresh manifest so resumed agents discover
        // every safely materialized reference instead of seeing only new rows.
        if (isProjectFileSeedSource(file.source)) {
          let existingBytes: Uint8Array;
          if (targetFd === null) {
            const existing = await lstat(abs);
            if (!existing.isFile()) continue;
            existingBytes = new Uint8Array(await readFile(abs));
          } else {
            if (sharedExisting?.kind !== "data") continue;
            existingBytes = sharedExisting.data;
          }
          provenance.push({
            path: rel,
            source: file.source,
            size: existingBytes.byteLength,
            mimeType: file.mimeType ?? detectMime(rel),
            checksumSha256: sha256(existingBytes),
          });
        }
        continue;
      }
      if (targetFd === null) {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, file.content);
      } else {
        writeFileExclusiveAt(targetFd, rel, file.content);
      }
      const size = typeof file.content === "string" ? Buffer.byteLength(file.content) : file.content.byteLength;
      seeded.push(rel);
      provenance.push({
        path: rel,
        source: file.source,
        size,
        mimeType: file.mimeType ?? detectMime(rel),
        checksumSha256: sha256(file.content),
      });
    }
  } finally {
    if (externalContextFd !== null) closeSync(externalContextFd);
  }

  const seedRecord = {
    ...(input.projectFilesTruncated ? { projectFilesTruncated: true } : {}),
    files: provenance,
  };
  const seedManifest = JSON.stringify({ seededAt: new Date().toISOString(), ...seedRecord }, null, 2);
  if (input.chatContextRoot) {
    const contextFd = await openInitializedChatContextFd(cwdPath, input.chatContextRoot);
    try {
      // The chat context rides the workspace push: an unchanged seed keeps its
      // bytes (and first `seededAt`), so it is not sent to the sandbox again.
      if (!seedManifestUnchanged(contextFd, seedRecord)) {
        writeFileAt(contextFd, WORKSPACE_SEED_MANIFEST_FILE, seedManifest);
      }
    } finally {
      closeSync(contextFd);
    }
  } else {
    if (sharedCwdFd === null) {
      await writeFile(resolveWorkspacePlatformFilePath(cwdPath, WORKSPACE_SEED_MANIFEST_FILE), seedManifest, "utf-8");
    } else {
      writeFileAt(sharedCwdFd, WORKSPACE_SEED_MANIFEST_FILE, seedManifest);
    }
  }
  if (!seeded.includes(WORKSPACE_SEED_MANIFEST_FILE)) seeded.push(WORKSPACE_SEED_MANIFEST_FILE);

  return { cwdPath, seededFiles: seeded, provenance };
}

async function seedWorkspaceCapabilities(
  input: Pick<WorkspaceSeedInput, "chatContextRoot" | "skills">,
  cwdPath: string,
  sharedCwdFd: number | null,
  seeded: string[],
  provenance: WorkspaceSeedProvenance[],
): Promise<void> {
  const capabilityRoot = input.chatContextRoot ?? cwdPath;
  const contextFd = input.chatContextRoot ? await openInitializedChatContextFd(cwdPath, input.chatContextRoot) : null;
  const descriptorFd = contextFd ?? sharedCwdFd;
  try {
    if (descriptorFd === null) {
      await installWorkspaceCapabilities(capabilityRoot, process.cwd());
    } else {
      await refreshWorkspaceCapabilitiesAtFd(descriptorFd, process.cwd());
    }

    for (const skill of input.skills ?? []) {
      const slug = safeSkillSlug(skill.slug);
      if (!slug) {
        provenance.push({
          path: `.skills/${skill.slug}/SKILL.md`,
          source: skill.source,
          size: skill.files.reduce((total, file) => total + Buffer.byteLength(file.content), 0),
          mimeType: "text/markdown",
          skippedReason: "unsafe_skill_slug",
        });
        continue;
      }
      for (const file of skill.files) {
        const skillRelPath = safeSkillFilePath(file.path);
        if (!skillRelPath) {
          provenance.push({
            path: `.skills/${slug}/${file.path}`,
            source: skill.source,
            size: Buffer.byteLength(file.content),
            mimeType: detectMime(file.path),
            skippedReason: "unsafe_skill_file_path",
          });
          continue;
        }
        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          const rel = `${providerDir}/skills/${slug}/${skillRelPath}`;
          const abs = join(capabilityRoot, rel);
          if (descriptorFd === null) {
            await mkdir(dirname(abs), { recursive: true });
            await writeFile(abs, file.content, "utf-8");
          } else {
            writeFileAt(descriptorFd, rel, file.content);
          }
          seeded.push(input.chatContextRoot ? relative(cwdPath, abs).split(sep).join("/") : rel);
        }
        provenance.push({
          path: `.skills/${slug}/${skillRelPath}`,
          source: skill.source,
          size: Buffer.byteLength(file.content),
          mimeType: detectMime(skillRelPath),
        });
      }
    }
  } finally {
    if (contextFd !== null) closeSync(contextFd);
  }
}

function seedLeafAbsent(rootFd: number, relativePath: string): boolean {
  return readFileAtBoundedResult(rootFd, relativePath, WORKSPACE_SEED_EXISTING_MAX_BYTES).kind === "absent";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function safeSkillSlug(slug: string): string | null {
  return /^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug) ? slug : null;
}

export function safeSkillFilePath(path: string): string | null {
  if (!path || path !== path.trim() || path !== path.normalize("NFC")) return null;
  const hasControlCharacter = Array.from(path).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (hasControlCharacter || path.includes("\\") || isAbsolute(path)) return null;
  if (path.startsWith("/") || path.endsWith("/") || path.startsWith(".")) return null;
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return path;
}

const PROVIDER_SKILL_TREE_DIRS = [".claude", ".codex", ".opencode"] as const;

export async function writeWorkspaceSkillFiles(input: {
  readonly cwdPath: string;
  readonly chatContextRoot?: string | null;
  readonly slug: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
}): Promise<{
  readonly confinedSlug: string | null;
  readonly written: readonly string[];
  readonly skippedFilePaths: readonly string[];
}> {
  const confinedSlug = safeSkillSlug(input.slug);
  if (!confinedSlug) {
    return { confinedSlug: null, written: [], skippedFilePaths: input.files.map((file) => file.path) };
  }
  const confinedFiles: Array<{ path: string; content: string }> = [];
  const skippedFilePaths: string[] = [];
  for (const file of input.files) {
    const skillRelPath = safeSkillFilePath(file.path);
    if (!skillRelPath) {
      skippedFilePaths.push(file.path);
      continue;
    }
    confinedFiles.push({ path: skillRelPath, content: file.content });
  }
  const contextFd = input.chatContextRoot
    ? await openInitializedChatContextFd(input.cwdPath, input.chatContextRoot)
    : null;
  const capabilityRootFd = contextFd ?? openSync(resolve(input.cwdPath), DIRECTORY_OPEN_FLAGS);
  const providerSkillFds: Array<{ providerDir: (typeof PROVIDER_SKILL_TREE_DIRS)[number]; fd: number }> = [];
  try {
    // Retain every destination before mutating any of them. This rejects a
    // planted provider-tree symlink before an older frozen version is cleared.
    for (const providerDir of PROVIDER_SKILL_TREE_DIRS) {
      const skillDirectory = `${providerDir}/skills/${confinedSlug}`;
      ensureDirectoryPathAt(capabilityRootFd, skillDirectory);
      providerSkillFds.push({ providerDir, fd: openDirectoryPathAt(capabilityRootFd, skillDirectory) });
    }

    const written: string[] = [];
    for (const provider of providerSkillFds) clearDirectoryContents(provider.fd);
    for (const file of confinedFiles) {
      for (const provider of providerSkillFds) {
        writeFileAt(provider.fd, file.path, file.content);
        const rel = `${provider.providerDir}/skills/${confinedSlug}/${file.path}`;
        written.push(rel);
      }
    }
    return { confinedSlug, written, skippedFilePaths };
  } finally {
    for (const provider of providerSkillFds) closeSync(provider.fd);
    closeSync(capabilityRootFd);
  }
}

// ───────────────────────────── watcher ─────────────────────────────

export interface WorkspaceWatcher {
  stop(): Promise<void>;
}

export interface WatchOptions {
  /** Debounce window — burst writes to the same file coalesce. Default 200ms. */
  debounceMs?: number;
  /** Override the project path policy. Receives path relative to cwd. */
  ignore?: (relPath: string) => boolean;
}

/**
 * Watch the cwd recursively and emit one `FileWritePayload` per debounced
 * change. Returns a watcher handle whose `stop()` cleanly tears down the
 * underlying FSWatcher and any pending timers.
 */
export function watchWorkspace(
  cwdPath: string,
  onFileWrite: (event: FileWritePayload) => void,
  options: WatchOptions = {},
): WorkspaceWatcher {
  const debounceMs = options.debounceMs ?? 200;
  const customIgnore = options.ignore;
  const absRoot = resolve(cwdPath);
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let fsWatcher: FSWatcher | null = null;
  let stopped = false;

  function shouldIgnore(relPath: string): boolean {
    if (!relPath || relPath === ".") return true;
    if (customIgnore?.(relPath)) return true;
    // Another chat saving into the shared project folder briefly creates
    // these; they are not a write by this chat.
    if (isDirectoryFdTemporaryName(basename(relPath))) return true;
    return isIgnoredWorkspacePath(relPath) || (isLegacyTaskWorkspace(cwdPath) && isLegacyTaskStudioPath(relPath));
  }

  async function emitChange(relPath: string): Promise<void> {
    if (stopped) return;
    if (shouldIgnore(relPath)) return;
    const abs = join(absRoot, relPath);
    try {
      const s = await stat(abs);
      if (!s.isFile()) return; // directories aren't file_write events
      onFileWrite({
        type: "file_write",
        path: relPath,
        size: s.size,
        mimeType: detectMime(relPath),
        deletedAt: null,
      });
    } catch {
      // File vanished between event and stat — treat as a delete.
      onFileWrite({
        type: "file_write",
        path: relPath,
        size: 0,
        mimeType: detectMime(relPath),
        deletedAt: new Date().toISOString(),
      });
    }
  }

  function schedule(relPath: string): void {
    const prior = pendingTimers.get(relPath);
    if (prior) clearTimeout(prior);
    const t = setTimeout(() => {
      pendingTimers.delete(relPath);
      void emitChange(relPath);
    }, debounceMs);
    pendingTimers.set(relPath, t);
  }

  try {
    fsWatcher = watch(absRoot, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      // `filename` from fs.watch is platform-dependent — on Linux it's
      // relative to the watched dir, on macOS it can be either form.
      const rel = relative(absRoot, resolve(absRoot, String(filename)));
      schedule(rel);
    });
  } catch (err) {
    // Recursive watch is not supported on every platform; we don't
    // promote that to a runtime error because workspace seeding still
    // works without live FS events (the UI reconciles on next read).
    fsWatcher = null;
    console.warn(`[workspace] watch unavailable for ${absRoot}: ${(err as Error).message}`);
  }

  return {
    async stop() {
      stopped = true;
      for (const t of pendingTimers.values()) clearTimeout(t);
      pendingTimers.clear();
      fsWatcher?.close();
      fsWatcher = null;
    },
  };
}

/**
 * MIME guess by extension. Coarse on purpose — the UI only needs the
 * leading "image/", "video/", "text/" segment to pick the right preview
 * component. Falls back to application/octet-stream.
 */
export function detectMime(relPath: string): string {
  const ext = extname(relPath).toLowerCase();
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html";
    case ".md":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".css":
      return "text/css";
    case ".js":
    case ".mjs":
      return "text/javascript";
    case ".json":
      return "application/json";
    case ".jsonl":
      return "application/x-ndjson";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".pdf":
      return "application/pdf";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    case ".eot":
      return "application/vnd.ms-fontobject";
    case ".zip":
      return "application/zip";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "application/octet-stream";
  }
}

/**
 * Walk the workspace and return a snapshot tree. Used by `/agent/sessions/:id/files`.
 * Honours the same ignore rules as the watcher.
 */
export interface WorkspaceFile {
  path: string;
  size: number;
  mimeType: string;
  mtimeMs: number;
}

export interface DescriptorBoundWorkspaceFile extends WorkspaceFile {
  parentPath: string | null;
  parentIdentity: DirectoryIdentity;
  fileIdentity: DirectoryIdentity;
}

export interface ListWorkspaceFilesOptions {
  /**
   * Require a complete snapshot. Any root, subtree, or file-stat failure aborts
   * the scan so destructive reconciliation cannot mistake I/O loss for deletion.
   */
  requireComplete?: boolean;
  /** Abort before returning a partial snapshot when this many files is exceeded. */
  maxFiles?: number;
  /** Count visible files, directories, and other entries to bound empty-directory fan-out. */
  maxEntries?: number;
  /** Root is depth 0; abort before descending below this directory depth. */
  maxDepth?: number;
  /** The project's own `ignore` list; honoured only by the descriptor-bound scan. */
  projectIgnore?: WorkspaceIgnoreRules;
  /** Legacy task roots still contain private provider and seed files. */
  legacyTaskWorkspace?: boolean;
}

export class WorkspaceScanLimitError extends Error {
  constructor(readonly limit: "files" | "entries" | "depth") {
    super(`Workspace scan ${limit} limit exceeded`);
    this.name = "WorkspaceScanLimitError";
  }
}

export async function listWorkspaceFiles(
  cwdPath: string,
  options: ListWorkspaceFilesOptions = {},
): Promise<WorkspaceFile[]> {
  const absRoot = resolve(cwdPath);
  const out: WorkspaceFile[] = [];
  let entriesVisited = 0;

  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    const entries = options.requireComplete
      ? await readdir(dir, { withFileTypes: true })
      : await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnoredWorkspacePath(rel) || (isLegacyTaskWorkspace(cwdPath) && isLegacyTaskStudioPath(rel))) continue;
      if (options.maxEntries !== undefined && entriesVisited >= options.maxEntries) {
        throw new WorkspaceScanLimitError("entries");
      }
      entriesVisited += 1;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (options.maxDepth !== undefined && depth >= options.maxDepth) {
          throw new WorkspaceScanLimitError("depth");
        }
        await walk(abs, rel, depth + 1);
      } else if (entry.isFile()) {
        const s = options.requireComplete ? await stat(abs) : await stat(abs).catch(() => null);
        if (!s) continue;
        if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
          throw new WorkspaceScanLimitError("files");
        }
        out.push({ path: rel, size: s.size, mimeType: detectMime(rel), mtimeMs: s.mtimeMs });
      }
    }
  }

  await walk(absRoot, "", 0);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/**
 * Descriptor-bound workspace snapshot used by destructive reconciliation.
 * Root and subtree replacement cannot redirect enumeration to a new pathname.
 */
export async function listWorkspaceFilesAt(
  workspaceRootFd: number,
  options: ListWorkspaceFilesOptions = {},
  dependencies: { listDirectoryNamesAt?: typeof listDirectoryNamesAt } = {},
): Promise<DescriptorBoundWorkspaceFile[]> {
  const out: DescriptorBoundWorkspaceFile[] = [];
  const listNames = dependencies.listDirectoryNamesAt ?? listDirectoryNamesAt;

  function walk(directoryFd: number, prefix: string): void {
    const directoryMetadata = fstatSync(directoryFd);
    const parentIdentity = { dev: directoryMetadata.dev, ino: directoryMetadata.ino };
    let names: string[];
    try {
      names = listNames(directoryFd);
    } catch (error) {
      if (options.requireComplete) throw error;
      return;
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (
        isIgnoredWorkspacePath(rel, options.projectIgnore) ||
        (options.legacyTaskWorkspace && isLegacyTaskStudioPath(rel))
      )
        continue;

      let childDirectoryFd: number | null;
      try {
        childDirectoryFd = openEnumeratedDirectoryChildFd(directoryFd, name);
      } catch (error) {
        if (options.requireComplete) throw error;
        continue;
      }
      if (childDirectoryFd !== null) {
        try {
          if (
            !isIgnoredWorkspacePath(rel, options.projectIgnore, true) &&
            !(options.legacyTaskWorkspace && isLegacyTaskStudioPath(rel))
          )
            walk(childDirectoryFd, rel);
        } finally {
          closeSync(childDirectoryFd);
        }
        continue;
      }

      try {
        const metadata = statEnumeratedRegularFileAt(directoryFd, name);
        if (metadata) {
          out.push({
            path: rel,
            size: metadata.size,
            mimeType: detectMime(rel),
            mtimeMs: metadata.mtimeMs,
            parentPath: prefix || null,
            parentIdentity,
            fileIdentity: { dev: metadata.dev, ino: metadata.ino },
          });
        } else if (options.requireComplete) {
          throw new Error(`Complete workspace scan encountered an unsafe entry at ${rel}`);
        }
      } catch (error) {
        if (options.requireComplete) throw error;
      }
    }
  }

  walk(workspaceRootFd, "");
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}
