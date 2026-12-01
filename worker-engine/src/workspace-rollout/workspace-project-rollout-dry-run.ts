import { isValidUUID } from "@/shared/validation.ts";

export type WorkspaceProjectRolloutEntryKind = "file" | "directory" | "unsupported";

export interface WorkspaceProjectRolloutDirectoryEntry {
  path: string;
  kind: WorkspaceProjectRolloutEntryKind;
}

export interface WorkspaceProjectRolloutDirectorySnapshot {
  exists: boolean;
  entries: WorkspaceProjectRolloutDirectoryEntry[];
}

export interface WorkspaceProjectRolloutTaskAuthority {
  taskId: string;
  createdAt: string;
  contextSlug: string | null;
}

export interface WorkspaceProjectRolloutInFlightSession {
  sessionId: string;
  taskId: string;
  status: string;
}

export interface WorkspaceProjectRolloutAuthority {
  projectId: string;
  workspaceModelEnabled: boolean;
  observedAt: string;
  tasks: WorkspaceProjectRolloutTaskAuthority[];
  inFlightSessions: WorkspaceProjectRolloutInFlightSession[];
}

export interface WorkspaceProjectRolloutSourceSnapshot {
  taskId: string;
  snapshot: WorkspaceProjectRolloutDirectorySnapshot;
}

export interface WorkspaceProjectRolloutDryRunInput {
  authority: WorkspaceProjectRolloutAuthority;
  sources: WorkspaceProjectRolloutSourceSnapshot[];
  target: WorkspaceProjectRolloutDirectorySnapshot;
}

type RolloutOccupant =
  | { kind: "canonical_target"; relativePath: string }
  | { kind: "legacy_task"; taskId: string; relativePath: string };

export interface WorkspaceProjectRolloutCollision {
  destinationRelativePath: string;
  reason: "multiple_sources" | "target_occupied" | "file_directory_conflict";
  sources: RolloutOccupant[];
}

export interface WorkspaceProjectRolloutCopyOperation {
  action: "copy";
  taskId: string;
  sourceRelativePath: string;
  destinationRelativePath: string;
}

export interface WorkspaceProjectRolloutRename {
  taskId: string;
  sourceRelativePath: "index.html";
  destinationRelativePath: string;
  slugSource: "durable_chat_context" | "task_id_fallback";
  reason: "later_root_index_collision";
}

export interface WorkspaceProjectRolloutDryRunReport {
  schemaVersion: 1;
  mode: "dry-run";
  applySupported: false;
  status: "ready" | "blocked";
  project: {
    id: string;
    workspaceModelEnabled: boolean;
  };
  authorityObservedAt: string;
  mergePolicy: {
    sourceDisposition: "copy_sources_retained";
    canonicalRootIndex: "first_created_task_wins";
    laterRootIndex: "<chat-slug>-index.html";
  };
  inFlightSessions: WorkspaceProjectRolloutInFlightSession[];
  sources: Array<{
    taskId: string;
    createdAt: string;
    contextSlug: string | null;
    sourceDirectoryExists: boolean;
    fileCount: number;
  }>;
  target: {
    exists: boolean;
    fileCount: number;
  };
  canonicalIndexWinner: {
    taskId: string;
    sourceRelativePath: "index.html";
    destinationRelativePath: "index.html";
  } | null;
  copyOperations: WorkspaceProjectRolloutCopyOperation[];
  renames: WorkspaceProjectRolloutRename[];
  unresolvedCollisions: WorkspaceProjectRolloutCollision[];
  unsupportedEntries: Array<{
    scope: "canonical_target" | "legacy_task";
    taskId?: string;
    relativePath: string;
  }>;
  blockers: Array<
    | { code: "WORKSPACE_MODEL_ALREADY_ENABLED"; count: 1 }
    | { code: "IN_FLIGHT_SESSIONS"; count: number }
    | { code: "UNRESOLVED_COLLISIONS"; count: number }
    | { code: "UNSUPPORTED_FILESYSTEM_ENTRIES"; count: number }
  >;
  summary: {
    taskCount: number;
    sourceDirectoriesFound: number;
    sourceFiles: number;
    targetFiles: number;
    plannedCopies: number;
    plannedRenames: number;
    unresolvedCollisions: number;
    unsupportedEntries: number;
    inFlightSessions: number;
  };
}

export interface WorkspaceProjectRolloutDryRunCliArgs {
  projectId: string;
}

/**
 * Pure copy-plan construction. It accepts only durable authority plus
 * descriptor-bound directory manifests and has no database or filesystem
 * capability.
 */
export function planWorkspaceProjectRolloutDryRun(
  input: WorkspaceProjectRolloutDryRunInput,
): WorkspaceProjectRolloutDryRunReport {
  assertAuthority(input.authority);
  const tasks = [...input.authority.tasks].sort(compareTasks);
  const sourcesByTask = validateAndIndexSources(tasks, input.sources);
  const targetEntries = validateSnapshot(input.target, "canonical target");
  const unsupportedEntries: WorkspaceProjectRolloutDryRunReport["unsupportedEntries"] = [];
  const occupants = new Map<string, { kind: WorkspaceProjectRolloutEntryKind; sources: RolloutOccupant[] }>();

  for (const entry of targetEntries) {
    if (entry.kind === "unsupported") {
      unsupportedEntries.push({ scope: "canonical_target", relativePath: entry.path });
      continue;
    }
    occupants.set(entry.path, {
      kind: entry.kind,
      sources: [{ kind: "canonical_target", relativePath: entry.path }],
    });
  }

  const copyOperations: WorkspaceProjectRolloutCopyOperation[] = [];
  const renames: WorkspaceProjectRolloutRename[] = [];
  const collisions = new Map<string, WorkspaceProjectRolloutCollision>();
  let canonicalIndexWinner: WorkspaceProjectRolloutDryRunReport["canonicalIndexWinner"] = null;
  let sourceDirectoriesFound = 0;
  let sourceFiles = 0;

  for (const task of tasks) {
    const source = sourcesByTask.get(task.taskId);
    if (!source) throw new Error(`missing legacy source snapshot for task ${task.taskId}`);
    if (source.exists) sourceDirectoriesFound++;
    const entries = validateSnapshot(source, `legacy task ${task.taskId}`).sort(compareEntries);
    sourceFiles += entries.filter((entry) => entry.kind === "file").length;

    for (const entry of entries) {
      const sourceRef: RolloutOccupant = {
        kind: "legacy_task",
        taskId: task.taskId,
        relativePath: entry.path,
      };
      if (entry.kind === "unsupported") {
        unsupportedEntries.push({
          scope: "legacy_task",
          taskId: task.taskId,
          relativePath: entry.path,
        });
        continue;
      }
      if (entry.kind === "directory") {
        reserveDirectory(entry.path, sourceRef, occupants, collisions);
        continue;
      }

      let destinationRelativePath = entry.path;
      if (entry.path === "index.html") {
        if (canonicalIndexWinner === null) {
          canonicalIndexWinner = {
            taskId: task.taskId,
            sourceRelativePath: "index.html",
            destinationRelativePath: "index.html",
          };
        } else {
          const slugSource = task.contextSlug ? "durable_chat_context" : "task_id_fallback";
          const slug = task.contextSlug ?? `chat-${task.taskId}`;
          destinationRelativePath = `${slug}-index.html`;
          renames.push({
            taskId: task.taskId,
            sourceRelativePath: "index.html",
            destinationRelativePath,
            slugSource,
            reason: "later_root_index_collision",
          });
        }
      }

      if (reserveFile(destinationRelativePath, sourceRef, occupants, collisions)) {
        copyOperations.push({
          action: "copy",
          taskId: task.taskId,
          sourceRelativePath: entry.path,
          destinationRelativePath,
        });
      }
    }
  }

  const unresolvedCollisions = [...collisions.values()]
    .map((collision) => ({
      ...collision,
      sources: dedupeAndSortOccupants(collision.sources),
    }))
    .sort((a, b) => a.destinationRelativePath.localeCompare(b.destinationRelativePath));
  unsupportedEntries.sort((a, b) => {
    const pathOrder = a.relativePath.localeCompare(b.relativePath);
    return pathOrder || (a.taskId ?? "").localeCompare(b.taskId ?? "");
  });

  const blockers: WorkspaceProjectRolloutDryRunReport["blockers"] = [];
  if (input.authority.workspaceModelEnabled) blockers.push({ code: "WORKSPACE_MODEL_ALREADY_ENABLED", count: 1 });
  if (input.authority.inFlightSessions.length > 0) {
    blockers.push({ code: "IN_FLIGHT_SESSIONS", count: input.authority.inFlightSessions.length });
  }
  if (unresolvedCollisions.length > 0) {
    blockers.push({ code: "UNRESOLVED_COLLISIONS", count: unresolvedCollisions.length });
  }
  if (unsupportedEntries.length > 0) {
    blockers.push({ code: "UNSUPPORTED_FILESYSTEM_ENTRIES", count: unsupportedEntries.length });
  }

  const targetFileCount = targetEntries.filter((entry) => entry.kind === "file").length;
  return {
    schemaVersion: 1,
    mode: "dry-run",
    applySupported: false,
    status: blockers.length === 0 ? "ready" : "blocked",
    project: {
      id: input.authority.projectId,
      workspaceModelEnabled: input.authority.workspaceModelEnabled,
    },
    authorityObservedAt: input.authority.observedAt,
    mergePolicy: {
      sourceDisposition: "copy_sources_retained",
      canonicalRootIndex: "first_created_task_wins",
      laterRootIndex: "<chat-slug>-index.html",
    },
    inFlightSessions: [...input.authority.inFlightSessions].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    sources: tasks.map((task) => {
      const source = sourcesByTask.get(task.taskId);
      if (!source) throw new Error(`missing legacy source snapshot for task ${task.taskId}`);
      return {
        taskId: task.taskId,
        createdAt: task.createdAt,
        contextSlug: task.contextSlug,
        sourceDirectoryExists: source.exists,
        fileCount: source.entries.filter((entry) => entry.kind === "file").length,
      };
    }),
    target: {
      exists: input.target.exists,
      fileCount: targetFileCount,
    },
    canonicalIndexWinner,
    copyOperations,
    renames,
    unresolvedCollisions,
    unsupportedEntries,
    blockers,
    summary: {
      taskCount: tasks.length,
      sourceDirectoriesFound,
      sourceFiles,
      targetFiles: targetFileCount,
      plannedCopies: copyOperations.length,
      plannedRenames: renames.length,
      unresolvedCollisions: unresolvedCollisions.length,
      unsupportedEntries: unsupportedEntries.length,
      inFlightSessions: input.authority.inFlightSessions.length,
    },
  };
}

export function parseWorkspaceProjectRolloutDryRunArgs(argv: string[]): WorkspaceProjectRolloutDryRunCliArgs {
  if (argv.includes("--apply") || argv.some((argument) => argument.startsWith("--apply="))) {
    throw new Error("workspace project rollout is dry-run only; --apply is not supported");
  }

  let projectId: string | null = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === undefined) break;
    if (argument.startsWith("--project-id=")) {
      if (projectId !== null) throw new Error("--project-id must be provided exactly once");
      projectId = argument.slice("--project-id=".length);
      continue;
    }
    if (argument === "--project-id") {
      if (projectId !== null) throw new Error("--project-id must be provided exactly once");
      projectId = argv[++index] ?? null;
      continue;
    }
    throw new Error(`unsupported argument: ${argument}`);
  }

  if (!projectId || !isValidUUID(projectId)) {
    throw new Error("--project-id must be an exact project UUID");
  }
  return { projectId: projectId.toLowerCase() };
}

function assertAuthority(authority: WorkspaceProjectRolloutAuthority): void {
  if (!isValidUUID(authority.projectId)) throw new Error("durable project authority is invalid");
  if (!Number.isFinite(Date.parse(authority.observedAt))) {
    throw new Error("durable project authority observation time is invalid");
  }
  const taskIds = new Set<string>();
  for (const task of authority.tasks) {
    if (!isValidUUID(task.taskId)) throw new Error("durable task authority is invalid");
    if (taskIds.has(task.taskId)) throw new Error(`duplicate durable task authority for ${task.taskId}`);
    taskIds.add(task.taskId);
    if (!Number.isFinite(Date.parse(task.createdAt))) {
      throw new Error(`durable task creation time is invalid for ${task.taskId}`);
    }
    if (task.contextSlug !== null && !isSafeChatSlug(task.contextSlug)) {
      throw new Error(`durable chat context slug is invalid for ${task.taskId}`);
    }
  }
  for (const session of authority.inFlightSessions) {
    if (!isValidUUID(session.sessionId) || !taskIds.has(session.taskId)) {
      throw new Error("in-flight session authority is invalid");
    }
    if (!["queued", "running", "awaiting_user", "compacting"].includes(session.status)) {
      throw new Error(`non-in-flight status ${session.status} was supplied as active authority`);
    }
  }
}

function validateAndIndexSources(
  tasks: WorkspaceProjectRolloutTaskAuthority[],
  sources: WorkspaceProjectRolloutSourceSnapshot[],
): Map<string, WorkspaceProjectRolloutDirectorySnapshot> {
  const taskIds = new Set(tasks.map((task) => task.taskId));
  const indexed = new Map<string, WorkspaceProjectRolloutDirectorySnapshot>();
  for (const source of sources) {
    if (!taskIds.has(source.taskId)) throw new Error(`legacy source is outside project authority: ${source.taskId}`);
    if (indexed.has(source.taskId)) throw new Error(`duplicate legacy source snapshot for task ${source.taskId}`);
    indexed.set(source.taskId, source.snapshot);
  }
  if (indexed.size !== tasks.length) throw new Error("legacy source snapshots do not match durable project tasks");
  return indexed;
}

function validateSnapshot(
  snapshot: WorkspaceProjectRolloutDirectorySnapshot,
  label: string,
): WorkspaceProjectRolloutDirectoryEntry[] {
  if (!snapshot.exists && snapshot.entries.length > 0) {
    throw new Error(`${label} cannot contain entries when its directory is absent`);
  }
  const paths = new Set<string>();
  for (const entry of snapshot.entries) {
    assertSafeRelativePath(entry.path, label);
    if (paths.has(entry.path)) throw new Error(`${label} contains duplicate entry ${entry.path}`);
    paths.add(entry.path);
  }
  return [...snapshot.entries];
}

function assertSafeRelativePath(path: string, label: string): void {
  if (
    !path ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`${label} contains an unsafe relative path`);
  }
}

function reserveDirectory(
  destinationPath: string,
  source: RolloutOccupant,
  occupants: Map<string, { kind: WorkspaceProjectRolloutEntryKind; sources: RolloutOccupant[] }>,
  collisions: Map<string, WorkspaceProjectRolloutCollision>,
): void {
  const conflict = findPathConflict(destinationPath, "directory", occupants);
  if (conflict) {
    recordCollision(collisions, destinationPath, conflict.reason, [...conflict.sources, source]);
    return;
  }
  const exact = occupants.get(destinationPath);
  if (exact?.kind === "directory") {
    exact.sources.push(source);
  } else {
    occupants.set(destinationPath, { kind: "directory", sources: [source] });
  }
}

function reserveFile(
  destinationPath: string,
  source: RolloutOccupant,
  occupants: Map<string, { kind: WorkspaceProjectRolloutEntryKind; sources: RolloutOccupant[] }>,
  collisions: Map<string, WorkspaceProjectRolloutCollision>,
): boolean {
  const conflict = findPathConflict(destinationPath, "file", occupants);
  if (conflict) {
    recordCollision(collisions, destinationPath, conflict.reason, [...conflict.sources, source]);
    return false;
  }
  occupants.set(destinationPath, { kind: "file", sources: [source] });
  return true;
}

function findPathConflict(
  destinationPath: string,
  requestedKind: "file" | "directory",
  occupants: Map<string, { kind: WorkspaceProjectRolloutEntryKind; sources: RolloutOccupant[] }>,
): { reason: WorkspaceProjectRolloutCollision["reason"]; sources: RolloutOccupant[] } | null {
  const exact = occupants.get(destinationPath);
  if (exact && !(requestedKind === "directory" && exact.kind === "directory")) {
    return {
      reason: exact.sources.some((source) => source.kind === "canonical_target")
        ? "target_occupied"
        : exact.kind === "file" && requestedKind === "file"
          ? "multiple_sources"
          : "file_directory_conflict",
      sources: exact.sources,
    };
  }

  const segments = destinationPath.split("/");
  for (let index = 1; index < segments.length; index++) {
    const parent = occupants.get(segments.slice(0, index).join("/"));
    if (parent && parent.kind !== "directory") {
      return { reason: "file_directory_conflict", sources: parent.sources };
    }
  }
  if (requestedKind === "file") {
    const childPrefix = `${destinationPath}/`;
    for (const [path, occupant] of occupants) {
      if (path.startsWith(childPrefix)) {
        return { reason: "file_directory_conflict", sources: occupant.sources };
      }
    }
  }
  return null;
}

function recordCollision(
  collisions: Map<string, WorkspaceProjectRolloutCollision>,
  destinationRelativePath: string,
  reason: WorkspaceProjectRolloutCollision["reason"],
  sources: RolloutOccupant[],
): void {
  const existing = collisions.get(destinationRelativePath);
  if (existing) {
    existing.sources.push(...sources);
    return;
  }
  collisions.set(destinationRelativePath, {
    destinationRelativePath,
    reason,
    sources,
  });
}

function dedupeAndSortOccupants(sources: RolloutOccupant[]): RolloutOccupant[] {
  const unique = new Map<string, RolloutOccupant>();
  for (const source of sources) {
    const key =
      source.kind === "canonical_target"
        ? `canonical_target:${source.relativePath}`
        : `legacy_task:${source.taskId}:${source.relativePath}`;
    unique.set(key, source);
  }
  return [...unique.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    const taskOrder = a.kind === "legacy_task" && b.kind === "legacy_task" ? a.taskId.localeCompare(b.taskId) : 0;
    return taskOrder || a.relativePath.localeCompare(b.relativePath);
  });
}

function compareTasks(a: WorkspaceProjectRolloutTaskAuthority, b: WorkspaceProjectRolloutTaskAuthority): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.taskId.localeCompare(b.taskId);
}

function compareEntries(a: WorkspaceProjectRolloutDirectoryEntry, b: WorkspaceProjectRolloutDirectoryEntry): number {
  if (a.kind === "directory" && b.kind !== "directory") return -1;
  if (a.kind !== "directory" && b.kind === "directory") return 1;
  return a.path.localeCompare(b.path);
}

function isSafeChatSlug(slug: string): boolean {
  return slug.length <= 48 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug) && !slug.includes("--");
}
