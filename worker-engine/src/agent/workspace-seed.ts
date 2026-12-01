/**
 * DB-backed workspace seed builder for the v2 agent loop.
 *
 * `workspace.ts` owns filesystem writes. This module owns the repo-specific
 * context extraction: task brief, DESIGN.md chain, project files, imports,
 * limits, denylist, and provenance.
 */

import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { FIGMA_MIME, normalizeMimeType } from "@/api/routes/files-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { importsRoot, resolveImportFilePathUnder } from "@/imports/import-paths.ts";
import { MAX_BRIDGE_FILE_BYTES } from "@/sandbox/bridge-limits.ts";
import { ProjectWorkspaceFolderLimitExceededError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  assertSafePathSegment,
  WORKSPACE_ROLLOUT_MAX_ENTRIES,
} from "@/workspace-rollout/workspace-project-files-projection.ts";
import { openInitializedChatContextFd } from "./chat-context.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  ensureDirectoryPathAt,
  openExistingDirectoryPathAt,
  readFileAtBoundedResult,
  removeFileInDirectoryIfBoundToHash,
  writeFileExclusiveAt,
} from "./directory-fd.ts";
import {
  buildFontsCss,
  buildFontsManifest,
  type FontInput,
  type FontsManifest,
  parseFontMeta,
} from "./font-face-css.ts";
import { mimeFromPath } from "./mime-detect.ts";
import { hostThenFilesIgnoreFileReader } from "./project-ignore-file-reader.ts";
import { projectFileSeedSource, projectFileWorkspacePath } from "./prompt-attachments.ts";
import {
  openCanonicalProjectWorkspaceFd,
  resolveClaimedWorkspaceMode,
  resolveTaskWorkspacePath,
  type SeededWorkspace,
  seedWorkspace,
  type WorkspacePromptContext,
  type WorkspaceSeedFile,
} from "./workspace.ts";
import {
  loadProjectIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";
import { derivePdfWorkspaceSeeds, PDF_PREVIEW_MAX_TOTAL_BYTES } from "./workspace-pdf-preview.ts";
import {
  resolveWorkspacePlatformFilePath,
  WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
  WORKSPACE_SEED_MANIFEST_FILE,
} from "./workspace-platform-files.ts";
import { prepareWorkspaceHostSeeds } from "./workspace-seed-file.ts";
import { canonicalFontMime, listProjectFileSeedPages, type ProjectFileSeedRow } from "./workspace-seed-listing.ts";
import {
  isInternalWorkspaceSeedPath,
  legacyOwnedWorkspaceSeedPath,
  PROJECT_FONT_REFERENCES_WORKSPACE_BUCKET,
  PROJECT_IMPORTS_WORKSPACE_BUCKET,
} from "./workspace-seed-paths.ts";

const DEFAULT_MAX_SINGLE_FILE_BYTES = MAX_BRIDGE_FILE_BYTES;
const DEFAULT_MAX_TOTAL_BYTES = 60 * 1024 * 1024;
export const PROJECT_FILE_STORAGE_GET_CONCURRENCY = 4;
const BRAND_FONT_REFERENCES_DIR = PROJECT_FONT_REFERENCES_WORKSPACE_BUCKET;
const BRAND_FONT_REFERENCES_PROMPT_PATH = `${BRAND_FONT_REFERENCES_DIR}/`;

const TEXT_MIME_RE = /^(text\/|application\/(json|x-ndjson|xml|javascript|typescript|pdf)\b)/i;
const BINARY_MIME_RE = /^(image\/|application\/pdf\b)/i;
const VIDEO_MIME_RE = /^video\//i;
const AUDIO_MIME_RE = /^audio\//i;
const FONT_MIME_RE = /^(font\/|application\/(x-font-ttf|x-font-otf|font-woff|vnd\.ms-fontobject)\b)/i;
const SECRET_RE =
  /(^|\/)((.*-)?\.env(\..*)?|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials?\.(json|ya?ml|txt)|secrets?\.(json|ya?ml|txt)|.*\.(pem|key|p12|pfx|crt|cer))$/i;

const EXCEEDS_TOTAL_SEED_LIMIT = "exceeds_total_seed_limit";

export const PROJECT_FILE_SEED_SKIP_REASONS = {
  figmaSourceExtracted: "figma_source_extracted",
} as const;

export interface SeedWorkspaceFromTaskOptions {
  taskId: string;
  /** Existing claimed session that owns durable host seed provenance. */
  sessionId?: string;
  /** Claimed session cwd; prevents post-claim seed path re-derivation. */
  cwdPath?: string;
  /** Flag-enabled chat-private platform root. */
  chatContextRoot?: string;
  artifactsRoot?: string;
  storage?: StorageDriver;
  maxSingleFileBytes?: number;
  maxTotalBytes?: number;
  priorityProjectFileIds?: readonly string[];
  fallbackBrief?: string;
  /**
   * The turn works on the project Drive, and the host copy never reaches it:
   * no project folder or file is written to the host tree, except the
   * uploaded fonts whose generated seeds go to the chat's private context.
   */
  projectTreeOnDrive?: boolean;
  /** Test-only race injection after retaining the canonical project cwd. */
  afterRetainCwdForTest?: () => Promise<void>;
}

interface TaskSeedRow {
  id: string;
  title: string | null;
  team_id: string | null;
  project_id: string | null;
}

interface ImportSeedRow {
  id: string;
  type: string;
  label: string;
  payload: unknown;
  size_bytes: string | number | null;
  status: string | null;
  created_at: Date | string;
}

interface Budget {
  maxSingleFileBytes: number;
  maxTotalBytes: number;
  usedBytes: number;
}

export async function seedWorkspaceFromTask(
  pool: PgPool,
  options: SeedWorkspaceFromTaskOptions,
): Promise<SeededWorkspace> {
  const task = await loadTaskSeedRow(pool, options.taskId);
  const cwdPath = options.cwdPath ?? resolveTaskWorkspacePath(options.taskId, options.artifactsRoot);
  const descriptorBoundCwd =
    task.project_id !== null && resolveClaimedWorkspaceMode(task.id, task.project_id, cwdPath) === "project";
  const retainedCwdFd = descriptorBoundCwd ? openCanonicalProjectWorkspaceFd(cwdPath) : null;
  try {
    await options.afterRetainCwdForTest?.();
    return await seedWorkspaceFromTaskRetained(pool, options, task, cwdPath, descriptorBoundCwd, retainedCwdFd);
  } finally {
    if (retainedCwdFd !== null) closeSync(retainedCwdFd);
  }
}

async function seedWorkspaceFromTaskRetained(
  pool: PgPool,
  options: SeedWorkspaceFromTaskOptions,
  task: TaskSeedRow,
  cwdPath: string,
  descriptorBoundCwd: boolean,
  retainedCwdFd: number | null,
): Promise<SeededWorkspace> {
  const storage = options.storage ?? getStorageDriver();
  const budget: Budget = {
    maxSingleFileBytes: options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES,
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    usedBytes: 0,
  };
  // Seeding honors the project's own ignore list, so an ignored dependency
  // tree is never recreated on the host and never counts toward the folder cap.
  let ignoreRules: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES;
  // Only the canonical project tree lives on the Drive; a legacy task-mode tree is still seeded in full.
  const treeOnDrive = options.projectTreeOnDrive === true && descriptorBoundCwd;
  if (descriptorBoundCwd && task.project_id && retainedCwdFd !== null) {
    const reader = hostThenFilesIgnoreFileReader(pool, storage, task.project_id, retainedCwdFd);
    ignoreRules = await loadProjectIgnoreRules(reader, { task_id: task.id, project_id: task.project_id });
    if (!treeOnDrive) await materializeLiveProjectFolders(pool, task.project_id, retainedCwdFd, ignoreRules);
  }
  await migrateLegacyOwnedWorkspaceSeeds(cwdPath, options.chatContextRoot, retainedCwdFd);
  const designMd = await loadDesignMdSeed(pool, storage, task);
  const taskBrief = (await loadTaskBrief(pool, task.id)) ?? options.fallbackBrief ?? "";
  const files: WorkspaceSeedFile[] = [];

  const priorityProjectFileIds = options.priorityProjectFileIds ?? [];
  const {
    files: projectFiles,
    truncated: projectFilesTruncated,
    seededPriorityIds,
  } = await loadProjectFileSeeds(
    pool,
    storage,
    task,
    budget,
    priorityProjectFileIds,
    cwdPath,
    options.chatContextRoot,
    retainedCwdFd,
    ignoreRules,
    treeOnDrive,
  );
  files.push(...projectFiles);
  files.push(...(await derivePriorityPdfSeeds(projectFiles, seededPriorityIds, budget)));
  files.push(...(await loadImportSeeds(pool, options.taskId, budget)));

  // Uploaded fonts are prepared server-side for HTML output and staged under a
  // stable workspace path for non-HTML renderers that must load files directly.
  const fonts = buildGeneratedFontSeeds(files);
  files.push(...fonts.seeds);
  const effectiveDesignMd = appendBrandFontsBlock(designMd, fonts.families);
  const workspacePromptContext: WorkspacePromptContext | undefined = options.chatContextRoot
    ? { taskBrief, designMd: effectiveDesignMd }
    : undefined;
  if (!options.sessionId) {
    const workspace = await seedWorkspace({
      taskId: options.taskId,
      artifactsRoot: options.artifactsRoot,
      cwdPath,
      descriptorBoundCwd,
      retainedDescriptorCwdFd: retainedCwdFd ?? undefined,
      projectFilesTruncated,
      chatContextRoot: options.chatContextRoot,
      ...(options.chatContextRoot ? {} : { taskBrief, designMd: effectiveDesignMd }),
      files,
    });
    return workspacePromptContext ? { ...workspace, workspacePromptContext } : workspace;
  }

  if (options.chatContextRoot) {
    const workspace = await seedWorkspace({
      taskId: options.taskId,
      artifactsRoot: options.artifactsRoot,
      cwdPath,
      descriptorBoundCwd,
      retainedDescriptorCwdFd: retainedCwdFd ?? undefined,
      projectFilesTruncated,
      chatContextRoot: options.chatContextRoot,
      files,
    });
    return { ...workspace, workspacePromptContext };
  }

  if (descriptorBoundCwd) {
    return seedWorkspace({
      taskId: options.taskId,
      artifactsRoot: options.artifactsRoot,
      cwdPath,
      descriptorBoundCwd,
      retainedDescriptorCwdFd: retainedCwdFd ?? undefined,
      projectFilesTruncated,
      taskBrief,
      designMd: effectiveDesignMd,
      files,
    });
  }

  const prepared = await prepareWorkspaceHostSeeds(pool, {
    taskId: options.taskId,
    sessionId: options.sessionId,
    cwdPath,
    seeds: [
      { path: "brief.md", content: taskBrief, source: "task.brief", mimeType: "text/markdown" },
      { path: "design.md", content: effectiveDesignMd, source: "design_md_chain", mimeType: "text/markdown" },
    ],
  });
  const workspace = await seedWorkspace({
    taskId: options.taskId,
    artifactsRoot: options.artifactsRoot,
    cwdPath,
    descriptorBoundCwd,
    retainedDescriptorCwdFd: retainedCwdFd ?? undefined,
    projectFilesTruncated,
    chatContextRoot: options.chatContextRoot,
    files,
    hostContextProvenance: prepared.internalSeeds.map((seed) => ({
      path: seed.path,
      source: seed.source,
      size: seed.size,
      mimeType: seed.mimeType,
      checksumSha256: seed.sha256,
    })),
  });
  return {
    ...workspace,
    seededFiles: [...prepared.createdPaths, ...workspace.seededFiles],
  };
}

async function materializeLiveProjectFolders(
  pool: Pick<PgPool, "query">,
  projectId: string,
  retainedCwdFd: number,
  ignoreRules: WorkspaceIgnoreRules,
): Promise<void> {
  // The SQL walk applies the host's ordered verdict to every folder level: the
  // last rule matching the folder decides it (`*` -> LIKE `%`), and an ignored
  // folder is pruned with everything below it, exactly as
  // `matchesWorkspaceIgnoreRules` treats a folder. A `!` re-includes only the
  // folder it matches, so the bounded LIMIT counts kept folders only.
  const ruleKinds = ignoreRules.map((rule) => rule.kind);
  const rulePatterns = ignoreRules.map((rule) =>
    rule.kind === "name" ? rule.pattern.replace(/[%_]/g, "\\$&").replaceAll("*", "%") : rule.pattern,
  );
  const ruleNegated = ignoreRules.map((rule) => rule.negated === true);
  const ignoredFolder = (name: string, path: string) => `COALESCE((
         SELECT NOT rule.negated
           FROM unnest($2::text[], $3::text[], $4::boolean[]) WITH ORDINALITY AS rule(kind, pattern, negated, ord)
          WHERE CASE rule.kind WHEN 'name' THEN ${name} LIKE rule.pattern ELSE ${path} = rule.pattern END
          ORDER BY rule.ord DESC
          LIMIT 1), FALSE)`;
  const result = await pool.query<{ path: string }>(
    `WITH RECURSIVE live_folder_paths AS (
       SELECT id, parent_folder_id, name, name::text AS path, ARRAY[id] AS ancestry, 1 AS depth
         FROM project_folders
        WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL
          AND NOT ${ignoredFolder("name", "name")}
       UNION ALL
       SELECT child.id, child.parent_folder_id, child.name,
              parent.path || '/' || child.name, parent.ancestry || child.id, parent.depth + 1
         FROM project_folders child
         JOIN live_folder_paths parent ON parent.id = child.parent_folder_id
        WHERE child.project_id = $1 AND child.deleted_at IS NULL
          AND NOT child.id = ANY(parent.ancestry)
          AND NOT ${ignoredFolder("child.name", "parent.path || '/' || child.name")}
     )
     SELECT path
       FROM live_folder_paths
      ORDER BY depth ASC, path ASC
      LIMIT $5`,
    [projectId, ruleKinds, rulePatterns, ruleNegated, WORKSPACE_ROLLOUT_MAX_ENTRIES + 1],
  );
  if (result.rows.length > WORKSPACE_ROLLOUT_MAX_ENTRIES) {
    throw new ProjectWorkspaceFolderLimitExceededError(WORKSPACE_ROLLOUT_MAX_ENTRIES);
  }
  for (const row of result.rows) {
    const segments = row.path.split("/");
    if (segments.some((segment) => segment.startsWith("."))) continue;
    for (const segment of segments) assertSafePathSegment(segment);
    ensureDirectoryPathAt(retainedCwdFd, row.path);
  }
}

async function loadTaskSeedRow(pool: PgPool, taskId: string): Promise<TaskSeedRow> {
  const result = await pool.query<TaskSeedRow>(
    `SELECT id, title, team_id, project_id
       FROM tasks
      WHERE id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Task ${taskId} not found while seeding workspace`);
  return row;
}

async function loadTaskBrief(pool: PgPool, taskId: string): Promise<string | null> {
  const taskMessage = await pool.query<{ content: string | null }>(
    `SELECT content
       FROM task_messages
      WHERE task_id = $1
        AND role = 'user'
        AND message_type = 'text'
      ORDER BY created_at ASC
      LIMIT 1`,
    [taskId],
  );
  if (taskMessage.rows.length > 0) return taskMessage.rows[0]?.content ?? "";

  const agentMessage = await pool.query<{ content: string | null }>(
    `SELECT
        CASE
          WHEN jsonb_typeof(am.content) = 'object' THEN NULLIF(am.content->>'text', '')
          WHEN jsonb_typeof(am.content) = 'string' THEN NULLIF(am.content #>> '{}', '')
          ELSE NULL
        END AS content
       FROM agent_messages am
       JOIN agent_sessions s ON s.id = am.session_id
      WHERE s.task_id = $1
        AND s.status != 'archived'
        AND am.role = 'user'
        AND am.message_type = 'message'
      ORDER BY am.created_at ASC
      LIMIT 1`,
    [taskId],
  );
  const agentMessageContent = agentMessage.rows[0]?.content?.trim();
  return agentMessageContent ? agentMessageContent : null;
}

async function loadDesignMdSeed(pool: PgPool, storage: StorageDriver, task: TaskSeedRow): Promise<string> {
  if (!task.team_id || !task.project_id) return "";

  const folderIds = await loadFolderScopeIds(pool, task.id);
  const blocks: Array<{ title: string; content: string }> = [];

  if (folderIds.length > 0) {
    const folderRows = await pool.query<{
      id: string;
      parent_folder_id: string | null;
      storage_path: string | null;
      updated_at: string;
    }>(
      `SELECT pf.id, pf.parent_folder_id, pf.storage_path, pf.updated_at
         FROM project_files pf
        WHERE pf.project_id = $1
          AND pf.parent_folder_id = ANY($2::uuid[])
          AND pf.kind = 'design_md'
          AND pf.deleted_at IS NULL
          AND pf.upload_status = 'active'
        ORDER BY pf.updated_at DESC`,
      [task.project_id, folderIds],
    );
    for (const row of folderRows.rows) {
      const content = await readTextFromStorage(storage, row.storage_path);
      if (content) blocks.push({ title: `Folder design.md (${row.parent_folder_id})`, content });
    }
  }

  const projectRow = await pool.query<{ id: string; storage_path: string | null; updated_at: string }>(
    `SELECT pf.id, pf.storage_path, pf.updated_at
       FROM project_files pf
      WHERE pf.project_id = $1
        AND pf.kind = 'design_md'
        AND pf.parent_folder_id IS NULL
        AND pf.deleted_at IS NULL
        AND pf.upload_status = 'active'
      ORDER BY pf.updated_at DESC
      LIMIT 1`,
    [task.project_id],
  );
  const projectContent = await readTextFromStorage(storage, projectRow.rows[0]?.storage_path ?? null);
  if (projectContent) blocks.push({ title: "Project design.md", content: projectContent });

  // The project's team, not the chat's: a Marketplace talent's chat is filed under the talent's team
  // (migration 382) but works on the client's brand.
  const teamRow = await pool.query<{ design_md: string | null }>(
    `SELECT design_md FROM teams WHERE id = COALESCE((SELECT team_id FROM projects WHERE id = $2), $1)`,
    [task.team_id, task.project_id],
  );
  const teamDesign = teamRow.rows[0]?.design_md;
  if (teamDesign?.trim()) blocks.push({ title: "Team design.md", content: teamDesign });

  return blocks.map((block) => `# ${block.title}\n\n${block.content.trim()}`).join("\n\n");
}

async function loadFolderScopeIds(pool: PgPool, taskId: string): Promise<string[]> {
  const rows = await pool.query<{ folder_id: string }>(
    `SELECT folder_id
       FROM chat_scopes
      WHERE task_id = $1
        AND scope_kind = 'folder'
        AND folder_id IS NOT NULL
      ORDER BY created_at ASC`,
    [taskId],
  );
  return rows.rows.map((row) => row.folder_id);
}

async function loadProjectFileSeeds(
  pool: PgPool,
  storage: StorageDriver,
  task: TaskSeedRow,
  budget: Budget,
  priorityProjectFileIds: readonly string[],
  cwdPath: string,
  chatContextRoot?: string,
  retainedCwdFd: number | null = null,
  ignoreRules: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
  /** On a Drive turn only the uploaded fonts are read (`projectTreeOnDrive`). */
  fontsOnly = false,
): Promise<{ files: WorkspaceSeedFile[]; truncated: boolean; seededPriorityIds: string[] }> {
  if (!task.project_id) return { files: [], truncated: false, seededPriorityIds: [] };

  const manifestEntries = await loadWorkspaceSeedManifest(cwdPath, chatContextRoot, retainedCwdFd);
  const files: WorkspaceSeedFile[] = [];
  let projectBudget = budget;
  // Set once the budget first turns a file away; from then on only files that
  // could still fit are read, so the seeded files match a full read exactly.
  let budgetRefused = false;
  let sizeFilteredRead = false;
  // The listing may stand an attached path's newest row in for the attached
  // id; the attachment's PDF previews follow the row that is seeded.
  let seededPriorityIds: string[] = [];
  for await (const page of listProjectFileSeedPages(pool, {
    projectId: task.project_id,
    priorityProjectFileIds,
    ignoreRules,
    fontsOnly,
    admittableBytes: () => {
      if (!budgetRefused) return null;
      sizeFilteredRead = true;
      return Math.max(0, projectBudget.maxTotalBytes - projectBudget.usedBytes);
    },
  })) {
    if (page.priority) {
      projectBudget = reservePdfPreviewBudget(page.rows, budget);
      seededPriorityIds = page.rows.map((row) => row.id);
    }
    const prepared = page.rows.map((row, index) => prepareProjectFileSeed(row, projectBudget, index));
    const downloadable = prepared.filter(
      (entry) => entry.file === null && (entry.storagePath !== null || entry.inlineContent !== null),
    );
    const downloadedByIndex = await downloadProjectFileSeeds(
      downloadable,
      storage,
      cwdPath,
      manifestEntries,
      projectBudget,
      retainedCwdFd,
    );
    const pageFiles = prepared.map(
      (entry) => entry.file ?? downloadedByIndex.get(entry.index) ?? missingStorageFile(entry),
    );
    files.push(...pageFiles);
    if (pageFiles.some((file) => file.skippedReason === EXCEEDS_TOTAL_SEED_LIMIT)) budgetRefused = true;
  }
  budget.usedBytes = projectBudget.usedBytes;
  // Rows too large for the remaining budget were not read, so they are not listed.
  return { files, truncated: sizeFilteredRead, seededPriorityIds };
}

/** Holds back room for the attached PDF's preview pages. */
function reservePdfPreviewBudget(priorityRows: readonly ProjectFileSeedRow[], budget: Budget): Budget {
  const priorityBytes = priorityRows.reduce((total, row) => total + (numericSize(row.size_bytes) ?? 0), 0);
  const hasPriorityPdf = priorityRows.some((row) => row.mime_type === "application/pdf" || /\.pdf$/i.test(row.name));
  const previewReserve = hasPriorityPdf
    ? Math.min(PDF_PREVIEW_MAX_TOTAL_BYTES, Math.max(0, budget.maxTotalBytes - budget.usedBytes - priorityBytes))
    : 0;
  return previewReserve > 0 ? { ...budget, maxTotalBytes: budget.maxTotalBytes - previewReserve } : budget;
}

async function derivePriorityPdfSeeds(
  files: readonly WorkspaceSeedFile[],
  priorityProjectFileIds: readonly string[],
  budget: Budget,
): Promise<WorkspaceSeedFile[]> {
  if (priorityProjectFileIds.length === 0) return [];
  const prioritySources = new Set(priorityProjectFileIds.map(projectFileSeedSource));
  const derived: WorkspaceSeedFile[] = [];
  let remainingDerivedBytes = Math.min(
    PDF_PREVIEW_MAX_TOTAL_BYTES,
    Math.max(0, budget.maxTotalBytes - budget.usedBytes),
  );

  for (const file of files) {
    if (
      remainingDerivedBytes <= 0 ||
      !prioritySources.has(file.source) ||
      file.mimeType !== "application/pdf" ||
      !(file.content instanceof Uint8Array)
    ) {
      continue;
    }
    const seeds = await derivePdfWorkspaceSeeds(file, { maxBytes: remainingDerivedBytes });
    const bytes = seeds.reduce(
      (sum, seed) =>
        sum + (typeof seed.content === "string" ? Buffer.byteLength(seed.content) : (seed.content?.byteLength ?? 0)),
      0,
    );
    derived.push(...seeds);
    budget.usedBytes += bytes;
    remainingDerivedBytes -= bytes;
  }
  return derived;
}

interface PreparedProjectFileSeed {
  index: number;
  relPath: string;
  source: string;
  mimeType: string;
  size: number | null;
  checksumSha256: string | null;
  storagePath: string | null;
  file: WorkspaceSeedFile | null;
  allowZeroSize: boolean;
  /** A link's rendered reference: written like a file and charged to the budget in row order. */
  inlineContent: Uint8Array | null;
}

function prepareProjectFileSeed(row: ProjectFileSeedRow, budget: Budget, index = 0): PreparedProjectFileSeed {
  const relPath = projectFileWorkspacePath(row);
  const source = projectFileSeedSource(row.id);
  const mimeType = row.mime_type ?? mimeFromName(row.name);
  let size = numericSize(row.size_bytes);
  let file: WorkspaceSeedFile | null = null;
  let seedPath = relPath;
  let seedMimeType = mimeType;
  let inlineContent: Uint8Array | null = null;

  // Raw `.fig` bytes are opaque to the agent; only its extracted artifacts
  // (figma-index.md + assets) are seeded, so skip the source binary (§63).
  if (normalizeMimeType(row.mime_type) === FIGMA_MIME) {
    file = {
      path: relPath,
      source,
      mimeType,
      size: size ?? undefined,
      skippedReason: PROJECT_FILE_SEED_SKIP_REASONS.figmaSourceExtracted,
    };
  } else if (row.kind === "link") {
    seedPath = relPath.endsWith(".md") ? relPath : `${relPath}.md`;
    seedMimeType = "text/markdown";
    inlineContent = new TextEncoder().encode(renderLinkReference(row, normaliseJson(row.metadata)));
    size = inlineContent.byteLength;
  } else {
    const staticSkip = classifySeedCandidate(
      relPath,
      mimeType,
      size,
      {
        ...budget,
        maxTotalBytes: Number.POSITIVE_INFINITY,
      },
      row.workspaceModelEnabled === true,
    );
    if (staticSkip) {
      file = { path: relPath, source, mimeType, size: size ?? undefined, skippedReason: staticSkip };
    } else if (!row.storage_path) {
      file = {
        path: relPath,
        source,
        mimeType,
        size: size ?? undefined,
        skippedReason: "missing_storage_path",
      };
    }
  }

  return {
    index,
    relPath: seedPath,
    source,
    mimeType: seedMimeType,
    size,
    checksumSha256: normalizeSha256(row.checksum_sha256),
    storagePath: inlineContent ? null : row.storage_path,
    file,
    allowZeroSize: row.workspaceModelEnabled === true,
    inlineContent,
  };
}

interface WorkspaceSeedManifestEntry {
  path: string;
  source: string;
  size: number;
  checksumSha256: string;
}

export async function migrateLegacyOwnedWorkspaceSeeds(
  cwdPath: string,
  chatContextRoot?: string,
  retainedCwdFd: number | null = null,
  dependencies: { beforeRemoveForTest?: (path: string) => Promise<void> } = {},
): Promise<string[]> {
  const manifestEntries = await loadWorkspaceSeedManifest(cwdPath, chatContextRoot, retainedCwdFd);
  if (manifestEntries.size === 0) return [];

  let rootFd = retainedCwdFd;
  let ownsRootFd = false;
  if (rootFd === null) {
    await mkdir(cwdPath, { recursive: true });
    rootFd = openSync(cwdPath, DIRECTORY_OPEN_FLAGS);
    ownsRootFd = true;
  }

  const migrated: string[] = [];
  try {
    for (const entry of manifestEntries.values()) {
      const targetPath = legacyOwnedWorkspaceSeedPath(entry.path, entry.source);
      if (!targetPath || entry.size > MAX_BRIDGE_FILE_BYTES) continue;
      const source = readFileAtBoundedResult(rootFd, entry.path, MAX_BRIDGE_FILE_BYTES);
      if (
        source.kind !== "data" ||
        source.data.byteLength !== entry.size ||
        sha256(source.data) !== entry.checksumSha256
      ) {
        continue;
      }

      const target = readFileAtBoundedResult(rootFd, targetPath, MAX_BRIDGE_FILE_BYTES);
      if (target.kind === "absent") {
        writeFileExclusiveAt(rootFd, targetPath, source.data);
      } else if (
        target.kind !== "data" ||
        target.data.byteLength !== entry.size ||
        sha256(target.data) !== entry.checksumSha256
      ) {
        continue;
      }
      await dependencies.beforeRemoveForTest?.(entry.path);
      const sourceParentFd = openExistingDirectoryPathAt(rootFd, dirname(entry.path));
      if (sourceParentFd === null) continue;
      let removed = false;
      try {
        removed = removeFileInDirectoryIfBoundToHash(
          sourceParentFd,
          basename(entry.path),
          source.identity,
          entry.checksumSha256,
        );
      } finally {
        closeSync(sourceParentFd);
      }
      if (!removed) continue;
      migrated.push(entry.path);
    }
  } finally {
    if (ownsRootFd) closeSync(rootFd);
  }
  return migrated;
}

async function loadWorkspaceSeedManifest(
  cwdPath: string,
  chatContextRoot?: string,
  retainedCwdFd: number | null = null,
): Promise<Map<string, WorkspaceSeedManifestEntry>> {
  let contextFd: number | null = null;
  try {
    let manifestText: string;
    if (chatContextRoot) {
      contextFd = await openInitializedChatContextFd(cwdPath, chatContextRoot);
      const result = readFileAtBoundedResult(
        contextFd,
        WORKSPACE_SEED_MANIFEST_FILE,
        WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
      );
      if (result.kind !== "data") return new Map();
      manifestText = result.data.toString("utf-8");
    } else if (retainedCwdFd !== null) {
      const result = readFileAtBoundedResult(
        retainedCwdFd,
        WORKSPACE_SEED_MANIFEST_FILE,
        WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
      );
      if (result.kind !== "data") return new Map();
      manifestText = result.data.toString("utf-8");
    } else {
      manifestText = await readFile(resolveWorkspacePlatformFilePath(cwdPath, WORKSPACE_SEED_MANIFEST_FILE), "utf-8");
    }
    const raw = JSON.parse(manifestText) as unknown;
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { files?: unknown }).files)) return new Map();
    const entries = new Map<string, WorkspaceSeedManifestEntry>();
    for (const candidate of (raw as { files: unknown[] }).files) {
      if (!candidate || typeof candidate !== "object") continue;
      const entry = candidate as Partial<WorkspaceSeedManifestEntry>;
      const checksumSha256 = normalizeSha256(entry.checksumSha256);
      if (
        typeof entry.path !== "string" ||
        typeof entry.source !== "string" ||
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        !checksumSha256
      ) {
        continue;
      }
      entries.set(entry.path, { path: entry.path, source: entry.source, size: entry.size, checksumSha256 });
    }
    return entries;
  } catch {
    return new Map();
  } finally {
    if (contextFd !== null) closeSync(contextFd);
  }
}

async function readVerifiedWorkspaceFile(
  cwdPath: string,
  entry: PreparedProjectFileSeed,
  manifestEntries: ReadonlyMap<string, WorkspaceSeedManifestEntry>,
  retainedCwdFd: number | null,
): Promise<Uint8Array | null> {
  if (!entry.checksumSha256 || entry.size === null) return null;
  const provenance = manifestEntries.get(entry.relPath);
  if (
    !provenance ||
    provenance.path !== entry.relPath ||
    provenance.source !== entry.source ||
    provenance.size !== entry.size ||
    provenance.checksumSha256 !== entry.checksumSha256
  ) {
    return null;
  }
  try {
    let bytes: Uint8Array;
    if (retainedCwdFd !== null) {
      const result = readFileAtBoundedResult(retainedCwdFd, entry.relPath, MAX_BRIDGE_FILE_BYTES);
      if (result.kind !== "data") return null;
      bytes = result.data;
    } else {
      const target = join(cwdPath, entry.relPath);
      if (!(await lstat(target)).isFile()) return null;
      bytes = new Uint8Array(await readFile(target));
    }
    if (bytes.byteLength !== entry.size || sha256(bytes) !== entry.checksumSha256) return null;
    return bytes;
  } catch {
    return null;
  }
}

interface PendingProjectFileDownload {
  entry: PreparedProjectFileSeed;
  bytes: Promise<Uint8Array | null>;
  reservedBytes: number;
}

async function downloadProjectFileSeeds(
  entries: ReadonlyArray<PreparedProjectFileSeed>,
  storage: StorageDriver,
  cwdPath: string,
  manifestEntries: ReadonlyMap<string, WorkspaceSeedManifestEntry>,
  budget: Budget,
  retainedCwdFd: number | null,
): Promise<Map<number, WorkspaceSeedFile>> {
  const files = new Map<number, WorkspaceSeedFile>();
  const pending: PendingProjectFileDownload[] = [];
  let reservedBytes = 0;
  let nextIndex = 0;

  // Reserve metadata sizes while GETs overlap, then commit actual sizes in row
  // order. A row blocked only by an in-flight reservation is retried after the
  // oldest result settles, preserving the serial priority/budget decisions.
  const settleFirst = async (): Promise<void> => {
    const current = pending.shift();
    if (!current) return;
    const bytes = await current.bytes;
    reservedBytes -= current.reservedBytes;
    files.set(current.entry.index, finalizeProjectFileDownload(current.entry, bytes, budget));
  };

  while (nextIndex < entries.length) {
    const entry = entries[nextIndex] as PreparedProjectFileSeed;
    const reservationSkip = classifySeedCandidate(
      entry.relPath,
      entry.mimeType,
      entry.size,
      {
        ...budget,
        usedBytes: budget.usedBytes + reservedBytes,
      },
      entry.allowZeroSize,
    );
    if (reservationSkip === EXCEEDS_TOTAL_SEED_LIMIT && pending.length > 0) {
      await settleFirst();
      continue;
    }
    if (reservationSkip) {
      files.set(entry.index, skippedProjectFile(entry, reservationSkip));
      nextIndex += 1;
      continue;
    }

    const reservedSize = entry.size ?? 0;
    pending.push({
      entry,
      reservedBytes: reservedSize,
      bytes: readProjectFileSeedBytes(entry, storage, cwdPath, manifestEntries, retainedCwdFd),
    });
    reservedBytes += reservedSize;
    nextIndex += 1;
    if (pending.length >= PROJECT_FILE_STORAGE_GET_CONCURRENCY) await settleFirst();
  }
  while (pending.length > 0) await settleFirst();
  return files;
}

function readProjectFileSeedBytes(
  entry: PreparedProjectFileSeed,
  storage: StorageDriver,
  cwdPath: string,
  manifestEntries: ReadonlyMap<string, WorkspaceSeedManifestEntry>,
  retainedCwdFd: number | null,
): Promise<Uint8Array | null> {
  if (entry.inlineContent) return Promise.resolve(entry.inlineContent);
  const storagePath = entry.storagePath;
  if (storagePath === null) return Promise.resolve(null);
  return readVerifiedWorkspaceFile(cwdPath, entry, manifestEntries, retainedCwdFd).then(
    (workspaceBytes) => workspaceBytes ?? readBytesFromStorage(storage, storagePath),
  );
}

function finalizeProjectFileDownload(
  entry: PreparedProjectFileSeed,
  bytes: Uint8Array | null,
  budget: Budget,
): WorkspaceSeedFile {
  const metadataSkip = classifySeedCandidate(entry.relPath, entry.mimeType, entry.size, budget, entry.allowZeroSize);
  if (metadataSkip) return skippedProjectFile(entry, metadataSkip);
  if (!bytes) return missingStorageFile(entry);
  const actualSizeSkip = classifySeedCandidate(
    entry.relPath,
    entry.mimeType,
    bytes.byteLength,
    budget,
    entry.allowZeroSize,
  );
  if (actualSizeSkip) return skippedProjectFile(entry, actualSizeSkip, bytes.byteLength);
  budget.usedBytes += bytes.byteLength;
  return {
    path: entry.relPath,
    source: entry.source,
    mimeType: entry.mimeType,
    content: bytes,
    size: bytes.byteLength,
    checksumSha256: sha256(bytes),
  };
}

function skippedProjectFile(
  entry: PreparedProjectFileSeed,
  skippedReason: string,
  size = entry.size ?? undefined,
): WorkspaceSeedFile {
  return {
    path: entry.relPath,
    source: entry.source,
    mimeType: entry.mimeType,
    size,
    skippedReason,
  };
}

function missingStorageFile(entry: PreparedProjectFileSeed): WorkspaceSeedFile {
  return skippedProjectFile(entry, "missing_storage_object");
}

async function loadImportSeeds(pool: PgPool, taskId: string, budget: Budget): Promise<WorkspaceSeedFile[]> {
  const rows = await pool.query<ImportSeedRow>(
    `SELECT id, type, label, payload, size_bytes, status, created_at
       FROM imports
      WHERE task_id = $1
      ORDER BY created_at ASC`,
    [taskId],
  );

  const files: WorkspaceSeedFile[] = [];
  for (const row of rows.rows) {
    const source = `imports:${row.id}`;
    const payload = normaliseJson(row.payload);
    files.push({
      path: `${PROJECT_IMPORTS_WORKSPACE_BUCKET}/${row.id}/metadata.json`,
      source,
      mimeType: "application/json",
      content: JSON.stringify(
        {
          id: row.id,
          type: row.type,
          label: row.label,
          status: row.status,
          payload,
          sizeBytes: numericSize(row.size_bytes),
        },
        null,
        2,
      ),
    });

    if (row.type !== "file_folder" || row.status !== "ready") continue;
    const relPaths = importManifestPaths(payload);
    for (const relPath of relPaths.length > 0 ? relPaths : await walkImportBlobPaths(row.id)) {
      const workspacePath = `${PROJECT_IMPORTS_WORKSPACE_BUCKET}/${row.id}/${relPath}`;
      const sourcePath = resolveImportFilePathUnder(importsRoot(), row.id, relPath);
      const safeRoot = resolve(importsRoot(), row.id);
      const real = await realpath(sourcePath).catch(() => null);
      if (!real?.startsWith(`${safeRoot}/`)) {
        files.push({ path: workspacePath, source, size: 0, skippedReason: "unsafe_import_path" });
        continue;
      }
      const st = await lstat(real).catch(() => null);
      if (!st?.isFile()) continue;
      const mimeType = mimeFromName(relPath);
      const skip = classifySeedCandidate(workspacePath, mimeType, st.size, budget);
      if (skip) {
        files.push({ path: workspacePath, source, mimeType, size: st.size, skippedReason: skip });
        continue;
      }
      const content = new Uint8Array(await readFile(real));
      budget.usedBytes += content.byteLength;
      files.push({ path: workspacePath, source, mimeType, content, size: content.byteLength });
    }
  }
  return files;
}

interface GeneratedFontSeeds {
  seeds: WorkspaceSeedFile[];
  families: FontsManifest["families"];
}

function buildGeneratedFontSeeds(files: WorkspaceSeedFile[]): GeneratedFontSeeds {
  const inputs: Array<FontInput & { originalPath: string; originalSource: string }> = [];
  for (const file of files) {
    if (!(file.content instanceof Uint8Array)) continue;
    const mime = canonicalFontMime(file.path);
    if (!mime) continue;
    inputs.push({
      meta: parseFontMeta(file.content, file.path),
      bytes: file.content,
      mime,
      originalPath: file.path,
      originalSource: file.source,
    });
  }
  if (inputs.length === 0) return { seeds: [], families: [] };

  const fontFileSeeds = buildWorkspaceVisibleFontSeeds(inputs);
  const css = buildFontsCss(inputs);
  if (!css) return { seeds: fontFileSeeds, families: [] };
  const families = buildFontsManifest(inputs.map((input) => input.meta)).families;
  // fonts.css is a server-internal asset: the preview/publish layers read it to
  // inject @font-face. It is intentionally not referenced by any agent prompt.
  return {
    seeds: [{ path: "fonts.css", source: "generated:fonts", mimeType: "text/css", content: css }, ...fontFileSeeds],
    families,
  };
}

function buildWorkspaceVisibleFontSeeds(
  inputs: Array<FontInput & { originalPath: string; originalSource: string }>,
): WorkspaceSeedFile[] {
  const usedPaths = new Set<string>();
  return inputs.map((input) => {
    const familySegment = safeReferencePathSegment(input.meta.family) ?? "Font";
    const fileName = safeFontFileName(input.originalPath, input.mime);
    const path = uniqueReferencePath(`${BRAND_FONT_REFERENCES_DIR}/${familySegment}/${fileName}`, usedPaths);
    return {
      path,
      source: input.originalSource,
      mimeType: input.mime,
      content: input.bytes,
      size: input.bytes.byteLength,
    };
  });
}

// Surfaces uploaded font families and the stable non-HTML font file directory
// through the brand chain agents already read (design.md).
function appendBrandFontsBlock(designMd: string, families: FontsManifest["families"]): string {
  if (families.length === 0) return designMd;
  const lines = families.map((family) => {
    const weights = [...family.weights].sort((a, b) => a - b).join(", ");
    const styles = family.styles.join(", ");
    return `- "${family.family}" — weights ${weights}; styles ${styles}`;
  });
  const block = [
    "# Brand fonts (uploaded by the user)",
    "",
    "The user uploaded these brand fonts. Treat them as the brand typography — they override any font choice in the design docs above for the families they cover. Apply a family by setting `font-family` to its name:",
    ...lines,
    "",
    "These fonts are already loaded automatically in preview and published output — reference a family by name only. Do not add `@font-face`, font `<link>` tags, or base64 font data yourself.",
    `Font files are available under ${BRAND_FONT_REFERENCES_PROMPT_PATH} for non-HTML pipelines (e.g. video renders) that need to load them explicitly.`,
  ].join("\n");
  return designMd ? `${designMd}\n\n${block}` : block;
}

function safeReferencePathSegment(value: string): string | null {
  const segment = value
    .replace(/[/\\\0]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+$/, "");
  return segment && !segment.startsWith(".") ? segment : null;
}

function safeFontFileName(originalPath: string, mime: string): string {
  const rawName = basename(originalPath).replace(SEED_UUID_PREFIX_RE, "");
  const cleaned = safeReferencePathSegment(rawName);
  if (cleaned && canonicalFontMime(cleaned)) return cleaned;
  const fallbackExt = fontExtensionForMime(mime);
  return `font${fallbackExt}`;
}

function uniqueReferencePath(path: string, usedPaths: Set<string>): string {
  if (!usedPaths.has(path)) {
    usedPaths.add(path);
    return path;
  }
  const extension = extname(path);
  const stem = extension ? path.slice(0, -extension.length) : path;
  for (let index = 2; ; index += 1) {
    const candidate = `${stem}-${index}${extension}`;
    if (!usedPaths.has(candidate)) {
      usedPaths.add(candidate);
      return candidate;
    }
  }
}

function fontExtensionForMime(mime: string): string {
  switch (mime) {
    case "font/woff2":
      return ".woff2";
    case "font/woff":
      return ".woff";
    case "font/ttf":
      return ".ttf";
    case "font/otf":
      return ".otf";
    default:
      return ".woff2";
  }
}

const SEED_UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

function classifySeedCandidate(
  relPath: string,
  mimeType: string,
  size: number | null,
  budget: Budget,
  allowZeroSize = false,
): string | null {
  if (hasUnsafePath(relPath)) return "unsafe_relative_path";
  if (SECRET_RE.test(relPath)) return "secret_denylist";
  if (size === null || size < 0 || (!allowZeroSize && size === 0)) return "missing_size";
  if (size > budget.maxSingleFileBytes) return "exceeds_single_file_limit";
  if (budget.usedBytes + size > budget.maxTotalBytes) return EXCEEDS_TOTAL_SEED_LIMIT;
  if (
    !TEXT_MIME_RE.test(mimeType) &&
    !BINARY_MIME_RE.test(mimeType) &&
    !VIDEO_MIME_RE.test(mimeType) &&
    !AUDIO_MIME_RE.test(mimeType) &&
    !FONT_MIME_RE.test(mimeType)
  )
    return "binary_not_seeded";
  return null;
}

function hasUnsafePath(relPath: string): boolean {
  if (isInternalWorkspaceSeedPath(relPath)) return false;
  return (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.includes("\0") ||
    relPath.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("."))
  );
}

function importManifestPaths(payload: Record<string, unknown>): string[] {
  const files = payload.files;
  if (!Array.isArray(files)) return [];
  const out: string[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const path = (file as { path?: unknown }).path;
    if (typeof path === "string" && !hasUnsafePath(path)) out.push(path);
  }
  return [...new Set(out)].sort();
}

async function walkImportBlobPaths(importId: string): Promise<string[]> {
  const root = resolve(importsRoot(), importId);
  const paths: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs);
      if (hasUnsafePath(rel)) continue;
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) paths.push(rel);
    }
  }

  await walk(root);
  return paths.sort();
}

async function readTextFromStorage(storage: StorageDriver, key: string | null): Promise<string> {
  if (!key) return "";
  const bytes = await readBytesFromStorage(storage, key);
  return bytes ? new TextDecoder().decode(bytes) : "";
}

async function readBytesFromStorage(storage: StorageDriver, key: string): Promise<Uint8Array | null> {
  try {
    const stream = await storage.getStream(key);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    if (isMissingStorageObjectError(err)) return null;
    throw err;
  }
}

function isMissingStorageObjectError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  if (e.code === "ENOENT" || e.code === "NoSuchKey") return true;
  if (e.name === "NoSuchKey" || e.name === "NotFound") return true;
  return typeof e.message === "string" && /missing storage key|no such file|no such key|not found/i.test(e.message);
}

function renderLinkReference(row: ProjectFileSeedRow, metadata: Record<string, unknown>): string {
  const lines = [`# ${row.name}`, "", `URL: ${row.external_url ?? ""}`];
  if (row.purpose) lines.push("", row.purpose);
  if (Object.keys(metadata).length > 0) lines.push("", "```json", JSON.stringify(metadata, null, 2), "```");
  return lines.join("\n");
}

function normaliseJson(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { value: raw };
    }
  }
  return raw as Record<string, unknown>;
}

function numericSize(value: string | number | null): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeSha256(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function mimeFromName(name: string): string {
  return mimeFromPath(name);
}
