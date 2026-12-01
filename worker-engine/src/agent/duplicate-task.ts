/**
 * Duplicate a chat task while RESETTING the context window, then seed an intent
 * recap so the agent still understands the task on the copy's first turn.
 *
 * Legacy task workspaces remain independent recursive cwd copies. Project
 * workspaces are already the canonical tree shared by every chat in the project,
 * so duplicating one creates only a new task/session/context snapshot that points
 * at the same project cwd. Copying that cwd would clone sibling chats' shared files
 * into a misleading task-private tree.
 *
 * The fresh context window comes from a new agent_sessions row with
 * provider_session_id = NULL (exactly what auto-compaction does). The recap is the
 * same compact_boundary primitive: summarize the source transcript and append one
 * boundary message; the null-session resume path (agent-worker.ts →
 * buildResumeSeedPrompt) prepends it on the copy's first turn.
 */

import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { copyOpenedFile, type OpenFileBelowRoot, walkSingleLinkTree } from "@/api/lib/descriptor-bound-file.ts";
import { isAgentCwdPlatformPath } from "@/api/routes/agent-cwd-platform-path-policy.ts";
import type { TaskRow, TaskStore } from "@/api/task-db.ts";
import { ConflictError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_SESSION_COMPACTING_STATUS, type AgentEventEnvelope } from "@/shared/types/events.ts";
import type { CompactTranscriptEntry } from "./compaction/compaction-prompt.ts";
import { transcriptEntries } from "./compaction/compaction-service.ts";
import { type SummarizeTranscriptOptions, summarizeTranscript } from "./compaction/summarize-transcript.ts";
import { DIRECTORY_OPEN_FLAGS } from "./directory-fd.ts";
import type { AgentSession, AgentSessionStore } from "./session.ts";
import { isIgnoredWorkspacePath, resolveClaimedWorkspaceMode } from "./workspace.ts";
import {
  hostWorkspaceIgnoreFileReader,
  loadProjectIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";

const log = createLogger("duplicate-task");

/**
 * Session statuses that mean a turn is in-flight. Must mirror the double-submit
 * lock in session.ts (`claimAgentSessionForTurn`, ~:192) — duplicating a cwd
 * mid-write would copy a torn workspace.
 */
export const IN_FLIGHT_AGENT_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
]);

/**
 * Pure path check (no I/O): copy project-owned files unless the source project's
 * `ignore` list excludes them. Platform state stays outside the copy at any
 * depth, under the same policy that keeps it off the session Files route
 * (`isAgentCwdPlatformPath`): the source chat's provider state (its logins and
 * transcripts, including a pre-#1632 chat's `.codex-home`), its session files and
 * its private chat context belong to the source owner, and the copy starts a
 * fresh provider session anyway.
 */
export function isDuplicatablePath(
  root: string,
  src: string,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
  isDirectory = false,
): boolean {
  const rel = relative(root, src);
  if (!rel) return true;
  if (isAgentCwdPlatformPath(rel.split(sep).join("/"))) return false;
  return !isIgnoredWorkspacePath(rel, projectIgnore, isDirectory);
}

/**
 * The single FS copy that reproduces the preview + carries brief.md / design.md /
 * references / result. The source is read through descriptors that never follow
 * a link (`walkSingleLinkTree`), and every copied file's bytes come from the very
 * descriptor whose type and link count were checked: a name the source's writer
 * swaps for a symlink or a hard link to provider state after that check is never
 * what lands in the copy. Symlinks and hard-linked files are left out, as is
 * whatever `isDuplicatablePath` refuses.
 *
 * `openFileAt` is the walk's file-open seam, for a test that races it.
 */
export async function copyTaskWorkspace(
  srcCwd: string,
  destCwd: string,
  openFileAt?: OpenFileBelowRoot,
): Promise<void> {
  const projectIgnore = await loadSourceProjectIgnore(srcCwd);
  const source = await open(srcCwd, DIRECTORY_OPEN_FLAGS);
  // A folder's mode is applied after its contents are written, deepest first, so
  // a read-only source folder does not refuse its own children.
  const directoryModes: Array<{ path: string; mode: number }> = [];
  try {
    await mkdir(destCwd, { recursive: true });
    directoryModes.push({ path: destCwd, mode: (await source.stat()).mode & 0o777 });
    await walkSingleLinkTree(source.fd, {
      admit: (path, isDirectory) => isDuplicatablePath(srcCwd, join(srcCwd, path), projectIgnore, isDirectory),
      openFileAt,
      visit: async (entry): Promise<undefined> => {
        const target = join(destCwd, entry.path);
        if (entry.kind === "directory") {
          await mkdir(target, { recursive: true });
          directoryModes.push({ path: target, mode: entry.mode });
          return;
        }
        const destination = await open(target, COPY_DESTINATION_FLAGS, entry.mode);
        try {
          await copyOpenedFile(entry.fd, destination);
          await destination.chmod(entry.mode);
        } finally {
          await destination.close();
        }
      },
    });
    for (const { path, mode } of directoryModes.reverse()) await chmod(path, mode);
  } finally {
    await source.close();
  }
}

/** The copy owns its fresh destination; an existing leaf is replaced as a file, never followed. */
const COPY_DESTINATION_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;

/** An unopenable source keeps the copy's own behaviour; the copy reports it. */
async function loadSourceProjectIgnore(srcCwd: string): Promise<WorkspaceIgnoreRules> {
  let rootFd: number;
  try {
    rootFd = openSync(srcCwd, DIRECTORY_OPEN_FLAGS);
  } catch {
    return NO_WORKSPACE_IGNORE_RULES;
  }
  try {
    return await loadProjectIgnoreRules(hostWorkspaceIgnoreFileReader(rootFd), {
      direction: "duplicate",
      workspace: srcCwd,
    });
  } finally {
    closeSync(rootFd);
  }
}

export interface DuplicateTaskSource {
  id: string;
  title: string | null;
  team_id: string | null;
  project_id: string | null;
}

export interface DuplicateTaskDeps {
  taskStore: Pick<TaskStore, "create" | "remove">;
  sessionStore: AgentSessionStore;
  /** Base artifacts dir used only for legacy task-mode duplicates. */
  artifactsDir: string;
  /** Injectable for tests; defaults to the real recursive task-mode cwd copy. */
  copyWorkspace?: (srcCwd: string, destCwd: string) => Promise<void>;
  /** Injectable for tests; defaults to the Anthropic-backed summarizer. */
  summarize?: (entries: readonly CompactTranscriptEntry[], opts: SummarizeTranscriptOptions) => Promise<string | null>;
  summarizeOptions?: SummarizeTranscriptOptions;
}

/**
 * Duplicate `source` into a new "<title> (copy)" task in the SAME project, owned
 * by `createdBy`. Throws ConflictError (409) if the source is mid-generation and
 * ValidationError (400) if it has no session/result to copy.
 */
export async function duplicateTask(
  deps: DuplicateTaskDeps,
  source: DuplicateTaskSource,
  createdBy: string,
): Promise<TaskRow> {
  const srcSession = await deps.sessionStore.getByTask(source.id);
  if (!srcSession) {
    throw new ValidationError("This chat has nothing to duplicate yet");
  }
  if (IN_FLIGHT_AGENT_SESSION_STATUSES.has(srcSession.status)) {
    throw new ConflictError("Stop the current generation before duplicating this chat");
  }
  const workspaceMode = resolveClaimedWorkspaceMode(source.id, source.project_id, srcSession.cwd_path);

  const baseTitle = source.title?.trim() || "Untitled";
  const newTask = await deps.taskStore.create({
    title: `${baseTitle} (copy)`,
    createdBy,
    ...(source.team_id ? { teamId: source.team_id } : {}),
    ...(source.project_id ? { projectId: source.project_id } : {}),
  });

  const copiesPrivateWorkspace = workspaceMode === "task";
  const newCwd = copiesPrivateWorkspace ? join(deps.artifactsDir, newTask.id) : srcSession.cwd_path;
  let newSession: AgentSession;
  try {
    if (copiesPrivateWorkspace) {
      const copy = deps.copyWorkspace ?? copyTaskWorkspace;
      await copy(srcSession.cwd_path, newCwd);

      // TOCTOU guard: task-mode duplication still performs an async recursive
      // copy. Re-read the source and reject a torn snapshot if a turn was
      // claimed, completed, or replaced during that copy.
      const postCopySession = await deps.sessionStore.getByTask(source.id);
      if (
        !postCopySession ||
        postCopySession.id !== srcSession.id ||
        postCopySession.turn_count !== srcSession.turn_count ||
        IN_FLIGHT_AGENT_SESSION_STATUSES.has(postCopySession.status)
      ) {
        throw new ConflictError("This chat started generating while duplicating — try again");
      }
    }

    // Idle session, provider_session_id = NULL → fresh context window on the
    // duplicate's first turn. Project mode retains the canonical shared cwd;
    // task mode points at the copied private cwd.
    newSession = await deps.sessionStore.getOrCreate({
      taskId: newTask.id,
      provider: srcSession.provider,
      cwdPath: newCwd,
    });
  } catch (err) {
    // A project cwd belongs to every sibling chat and must never be removed by
    // duplicate rollback. Only the task-private destination is disposable.
    await deps.taskStore.remove(newTask.id).catch(() => {});
    if (copiesPrivateWorkspace) {
      await rm(newCwd, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  // Recap is best-effort: workspace files still carry the material context, so
  // a transient summarizer error must not roll back a successful duplicate.
  await appendIntentRecap(deps, srcSession.id, newSession.id).catch((err) => {
    log.warn("Intent recap failed; keeping duplicate (workspace files carry context)", {
      source_task_id: source.id,
      new_task_id: newTask.id,
      error: err instanceof Error ? err.message : String(err),
    });
  });

  return newTask;
}

/**
 * Summarize the source transcript and append ONE compact_boundary to the new
 * session. No-op when the source has no messages or the summarizer returns null —
 * workspace files still carry the material context.
 */
async function appendIntentRecap(deps: DuplicateTaskDeps, srcSessionId: string, newSessionId: string): Promise<void> {
  const srcMessages = await deps.sessionStore.loadMessages(srcSessionId);
  const entries: CompactTranscriptEntry[] = transcriptEntries(srcMessages).map((e) => e.entry);
  if (entries.length === 0) return;

  const summarize = deps.summarize ?? summarizeTranscript;
  const summary = await summarize(entries, deps.summarizeOptions ?? {});
  if (!summary) return;

  const seq = (await deps.sessionStore.latestSeq(newSessionId)) + 1;
  const boundary: AgentEventEnvelope = {
    id: randomUUID(),
    session_id: newSessionId,
    seq,
    role: "system",
    message_type: "compact_boundary",
    content: { type: "compact_boundary", summary, compactedThroughSeq: 0, trigger: "auto" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
  await deps.sessionStore.appendMessage(boundary);
}
