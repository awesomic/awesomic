import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { openInitializedChatContextFd } from "../agent/chat-context.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  readFileAtBounded,
  readFileAtBoundedResult,
  unlinkFileAt,
  writeFileAt,
} from "../agent/directory-fd.ts";
import { isIgnoredWorkspacePath } from "../agent/workspace.ts";
import type { WorkspaceIgnoreRules } from "../agent/workspace-ignore-rules.ts";
import { resolveWorkspacePlatformFilePath, WORKSPACE_PUSH_PROVENANCE_FILE } from "../agent/workspace-platform-files.ts";
import { createLogger } from "../shared/logger.ts";
import { runInLanes } from "../shared/run-in-lanes.ts";
import type { SandboxHandle } from "./backend.ts";
import { MAX_BRIDGE_FILES } from "./bridge-limits.ts";
import {
  MAX_SANDBOX_WRITE_BATCH_BYTES,
  removeSandboxFiles,
  type WorkspaceSandboxWriteFile,
  writeSandboxFilesInBatches,
} from "./bridge-transfer.ts";
import { isSafeProvenancePath } from "./workspace-bridge-path-policy.ts";

export const WORKSPACE_PUSH_PROVENANCE_VERSION = 3;
export const WORKSPACE_PUSH_DIGEST_ALGORITHM = "sha256";
export const WORKSPACE_PUSH_PROVENANCE_MAX_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_BRIDGE_ROOT_KINDS = ["project", "chat_context"] as const;
export type WorkspaceBridgeRootKind = (typeof WORKSPACE_BRIDGE_ROOT_KINDS)[number];

export interface WorkspacePushProvenanceEntry {
  path: string;
  digest: string;
}

interface WorkspacePushProvenanceRoot {
  kind: WorkspaceBridgeRootKind;
  files: WorkspacePushProvenanceEntry[];
}

interface WorkspacePushProvenanceManifest {
  version: typeof WORKSPACE_PUSH_PROVENANCE_VERSION;
  digestAlgorithm: typeof WORKSPACE_PUSH_DIGEST_ALGORITHM;
  name: string;
  runtimeSessionId: string;
  roots: WorkspacePushProvenanceRoot[];
}

export interface ParsedWorkspacePushProvenance {
  name: string;
  runtimeSessionId: string;
  project: Map<string, string>;
  chatContext: Map<string, string>;
}

const HOST_DELETION_PROBE_CONCURRENCY = 32;
const BOTH_SIDES_CHANGE_READ_CONCURRENCY = 8;
const log = createLogger("workspace-push-provenance");

export async function removeHostDeletedProvenanceFiles(input: {
  sb: Pick<SandboxHandle, "removeFile">;
  provenance: ParsedWorkspacePushProvenance | null;
  roots: readonly {
    root: WorkspaceBridgeRootKind;
    hostRoot?: string;
    hostRootFd?: number;
    sandboxRoot: string;
  }[];
  ignoreRules: WorkspaceIgnoreRules;
  onFailure: (failure: {
    root: WorkspaceBridgeRootKind;
    path: string;
    reason: "probe_failed" | "removal_failed";
  }) => void;
  assertRemoveAllowed?: () => void;
}): Promise<Array<{ root: WorkspaceBridgeRootKind; path: string }>> {
  if (!input.provenance) return [];
  const candidates: Array<{ root: WorkspaceBridgeRootKind; path: string; sandboxPath: string }> = [];
  for (const root of input.roots) {
    let rootHandle: Awaited<ReturnType<typeof open>> | null = null;
    let rootFd = root.hostRootFd;
    if (rootFd === undefined) {
      try {
        rootHandle = await open(resolve(root.hostRoot as string), DIRECTORY_OPEN_FLAGS);
        rootFd = rootHandle.fd;
      } catch {
        input.onFailure({ root: root.root, path: "", reason: "probe_failed" });
        continue;
      }
    }
    try {
      const paths = [
        ...(root.root === "project" ? input.provenance.project.keys() : input.provenance.chatContext.keys()),
      ];
      const results = new Array<"present" | "absent" | "unsafe">(paths.length);
      await runInLanes(paths, HOST_DELETION_PROBE_CONCURRENCY, async (path, index) => {
        if (root.root === "project" && isIgnoredWorkspacePath(path, input.ignoreRules)) {
          results[index] = "present";
          return;
        }
        try {
          const read = readFileAtBoundedResult(rootFd, path, 0);
          results[index] =
            read.kind === "absent"
              ? "absent"
              : read.kind === "untrusted" && read.reason === "unsafe"
                ? "unsafe"
                : "present";
        } catch {
          results[index] = "unsafe";
        }
      });
      for (const [index, result] of results.entries()) {
        const path = paths[index];
        if (!path) continue;
        if (result === "unsafe") input.onFailure({ root: root.root, path, reason: "probe_failed" });
        if (result === "absent") candidates.push({ root: root.root, path, sandboxPath: join(root.sandboxRoot, path) });
      }
    } finally {
      await rootHandle?.close();
    }
  }
  const bySandboxPath = new Map(candidates.map((candidate) => [candidate.sandboxPath, candidate]));
  const failed = new Set<string>();
  await removeSandboxFiles(
    input.sb,
    candidates.map((candidate) => candidate.sandboxPath),
    (sandboxPath) => {
      failed.add(sandboxPath);
      const candidate = bySandboxPath.get(sandboxPath);
      if (candidate) input.onFailure({ root: candidate.root, path: candidate.path, reason: "removal_failed" });
    },
    input.assertRemoveAllowed,
  );
  const deleted = candidates.filter((candidate) => !failed.has(candidate.sandboxPath));
  for (const candidate of deleted) {
    input.provenance[candidate.root === "project" ? "project" : "chatContext"].delete(candidate.path);
  }
  return deleted.map(({ root, path }) => ({ root, path }));
}

export async function reconcileHostDeletedProvenanceFiles(input: {
  sb: Pick<SandboxHandle, "removeFile">;
  provenance: ParsedWorkspacePushProvenance | null;
  sandboxProjectRoot: string;
  projectRootFd: number | null;
  ignoreRules: WorkspaceIgnoreRules;
  chatContextRoot?: string | null;
  sandboxChatContextRoot?: string | null;
  onFailure: Parameters<typeof removeHostDeletedProvenanceFiles>[0]["onFailure"];
  assertRemoveAllowed?: () => void;
}): Promise<Array<{ root: WorkspaceBridgeRootKind; path: string }>> {
  const deleted = await removeHostDeletedProvenanceFiles({
    sb: input.sb,
    provenance: input.provenance,
    roots: [
      ...(input.projectRootFd !== null
        ? [{ root: "project" as const, hostRootFd: input.projectRootFd, sandboxRoot: input.sandboxProjectRoot }]
        : []),
      ...(input.chatContextRoot && input.sandboxChatContextRoot
        ? [
            {
              root: "chat_context" as const,
              hostRoot: input.chatContextRoot,
              sandboxRoot: input.sandboxChatContextRoot,
            },
          ]
        : []),
    ],
    ignoreRules: input.ignoreRules,
    onFailure: input.onFailure,
    assertRemoveAllowed: input.assertRemoveAllowed,
  });
  return deleted;
}

export async function detectBothSidesChanged(input: {
  sb: Pick<SandboxHandle, "readFile">;
  provenance: ParsedWorkspacePushProvenance | null;
  root: WorkspaceBridgeRootKind;
  path: string;
  sandboxPath: string;
  content: Buffer;
}): Promise<void> {
  const previousDigest = input.provenance?.[input.root === "project" ? "project" : "chatContext"].get(input.path);
  if (!previousDigest) return;
  const hostDigest = createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(input.content).digest("hex");
  if (hostDigest === previousDigest) return;
  if (input.content.byteLength > MAX_SANDBOX_WRITE_BATCH_BYTES) {
    log.debug("both-sides change check skipped for size", { path: input.path, bytes: input.content.byteLength });
    return;
  }
  try {
    const sandboxContent = await input.sb.readFile(input.sandboxPath);
    if (!sandboxContent) return;
    const sandboxDigest = createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(sandboxContent).digest("hex");
    if (sandboxDigest !== previousDigest && sandboxDigest !== hostDigest) {
      log.warn("both sides changed; host bytes win", { path: input.path });
    }
  } catch (error) {
    log.debug("both-sides change check could not read sandbox bytes", { path: input.path, error: String(error) });
  }
}

async function detectBothSidesChangedInLanes(
  sb: Pick<SandboxHandle, "readFile">,
  provenance: ParsedWorkspacePushProvenance | null,
  writes: readonly { root: WorkspaceBridgeRootKind; path: string; sandboxPath: string; content: Buffer }[],
): Promise<void> {
  await runInLanes(writes, BOTH_SIDES_CHANGE_READ_CONCURRENCY, async (write) => {
    await detectBothSidesChanged({ sb, provenance, ...write });
  });
}

export async function detectChatContextBothSidesChanged(
  sb: Pick<SandboxHandle, "readFile">,
  provenance: ParsedWorkspacePushProvenance | null,
  files: readonly { path: string; destinationPath: string; content: Buffer }[],
): Promise<void> {
  await detectBothSidesChangedInLanes(
    sb,
    provenance,
    files.map((file) => ({
      root: "chat_context",
      path: file.path,
      sandboxPath: file.destinationPath,
      content: file.content,
    })),
  );
}

export function createProvenanceAwareWriteQueue(input: {
  sb: Pick<SandboxHandle, "readFile" | "writeFile" | "writeFiles" | "mkdir" | "mkdirMany">;
  provenance: ParsedWorkspacePushProvenance | null;
  skipped: Record<string, number>;
  onTransfer: (result: Awaited<ReturnType<typeof writeSandboxFilesInBatches>>) => void;
  assertWriteAllowed?: () => void;
}): { queue(write: WorkspaceSandboxWriteFile): Promise<void>; flush(): Promise<void> } {
  let pending: WorkspaceSandboxWriteFile[] = [];
  let pendingBytes = 0;
  const flush = async () => {
    if (pending.length === 0) return;
    input.assertWriteAllowed?.();
    await detectBothSidesChangedInLanes(
      input.sb,
      input.provenance,
      pending.flatMap((write) =>
        write.sourcePath ? [{ ...write.sourcePath, sandboxPath: write.path, content: write.content }] : [],
      ),
    );
    input.onTransfer(await writeSandboxFilesInBatches(input.sb, pending, input.skipped, input.assertWriteAllowed));
    pending = [];
    pendingBytes = 0;
  };
  return {
    flush,
    async queue(write) {
      const writeBytes = write.content.byteLength;
      if (pending.length > 0 && pendingBytes + writeBytes > MAX_SANDBOX_WRITE_BATCH_BYTES) await flush();
      pending.push(write);
      pendingBytes += writeBytes;
      if (pendingBytes >= MAX_SANDBOX_WRITE_BATCH_BYTES) await flush();
    },
  };
}

export function parseWorkspacePushProvenance(raw: string): ParsedWorkspacePushProvenance | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const manifest = parsed as Partial<WorkspacePushProvenanceManifest>;
  if (
    manifest.version !== WORKSPACE_PUSH_PROVENANCE_VERSION ||
    manifest.digestAlgorithm !== WORKSPACE_PUSH_DIGEST_ALGORITHM ||
    typeof manifest.name !== "string" ||
    manifest.name.length === 0 ||
    typeof manifest.runtimeSessionId !== "string" ||
    manifest.runtimeSessionId.length === 0 ||
    !Array.isArray(manifest.roots) ||
    manifest.roots.length !== WORKSPACE_BRIDGE_ROOT_KINDS.length
  ) {
    return null;
  }
  const byKind = new Map<WorkspaceBridgeRootKind, Map<string, string>>();
  let totalFiles = 0;
  for (const root of manifest.roots) {
    if (
      !root ||
      typeof root !== "object" ||
      Array.isArray(root) ||
      !WORKSPACE_BRIDGE_ROOT_KINDS.includes(root.kind) ||
      !Array.isArray(root.files) ||
      byKind.has(root.kind)
    ) {
      return null;
    }
    totalFiles += root.files.length;
    if (totalFiles > MAX_BRIDGE_FILES) return null;
    const entries = new Map<string, string>();
    let previousPath = "";
    for (const candidate of root.files) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
      const entry = candidate as Partial<WorkspacePushProvenanceEntry>;
      if (
        typeof entry.path !== "string" ||
        typeof entry.digest !== "string" ||
        !isSafeProvenancePath(entry.path, root.kind) ||
        !/^[a-f0-9]{64}$/.test(entry.digest) ||
        entry.path <= previousPath ||
        entries.has(entry.path)
      ) {
        return null;
      }
      entries.set(entry.path, entry.digest);
      previousPath = entry.path;
    }
    byKind.set(root.kind, entries);
  }
  const project = byKind.get("project");
  const chatContext = byKind.get("chat_context");
  return project && chatContext
    ? {
        name: manifest.name,
        runtimeSessionId: manifest.runtimeSessionId,
        project,
        chatContext,
      }
    : null;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
  );
}

async function provenanceDirectoryIsSafe(
  workspaceDir: string,
  chatContextRoot: string | null | undefined,
  create: boolean,
): Promise<boolean> {
  const provenanceDir = dirname(
    resolveWorkspacePlatformFilePath(workspaceDir, WORKSPACE_PUSH_PROVENANCE_FILE, chatContextRoot),
  );
  try {
    const existing = await lstat(provenanceDir);
    return existing.isDirectory() && !existing.isSymbolicLink();
  } catch (error) {
    if (!isMissingFileError(error) || !create) return isMissingFileError(error);
  }
  try {
    await mkdir(provenanceDir, { recursive: true });
    const created = await lstat(provenanceDir);
    return created.isDirectory() && !created.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function readWorkspacePushProvenance(
  workspaceDir: string,
  chatContextRoot?: string | null,
): Promise<ParsedWorkspacePushProvenance | null> {
  if (chatContextRoot) {
    let chatContextFd: number | null = null;
    try {
      chatContextFd = await openInitializedChatContextFd(workspaceDir, chatContextRoot);
      const raw = readFileAtBounded(chatContextFd, WORKSPACE_PUSH_PROVENANCE_FILE, WORKSPACE_PUSH_PROVENANCE_MAX_BYTES);
      return raw ? parseWorkspacePushProvenance(raw.toString("utf-8")) : null;
    } catch {
      return null;
    } finally {
      if (chatContextFd !== null) closeSync(chatContextFd);
    }
  }
  if (!(await provenanceDirectoryIsSafe(workspaceDir, chatContextRoot, false))) return null;
  const manifestPath = resolveWorkspacePlatformFilePath(workspaceDir, WORKSPACE_PUSH_PROVENANCE_FILE, chatContextRoot);
  try {
    const stat = await lstat(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > WORKSPACE_PUSH_PROVENANCE_MAX_BYTES) return null;
    const raw = await readFile(manifestPath);
    if (raw.byteLength > WORKSPACE_PUSH_PROVENANCE_MAX_BYTES) return null;
    return parseWorkspacePushProvenance(raw.toString("utf-8"));
  } catch {
    return null;
  }
}

export async function invalidateWorkspacePushProvenance(
  workspaceDir: string,
  chatContextRoot?: string | null,
): Promise<boolean> {
  if (chatContextRoot) {
    let chatContextFd: number | null = null;
    try {
      chatContextFd = await openInitializedChatContextFd(workspaceDir, chatContextRoot);
      return unlinkFileAt(chatContextFd, WORKSPACE_PUSH_PROVENANCE_FILE);
    } catch {
      return false;
    } finally {
      if (chatContextFd !== null) closeSync(chatContextFd);
    }
  }
  if (!(await provenanceDirectoryIsSafe(workspaceDir, chatContextRoot, false))) return false;
  try {
    await unlink(resolveWorkspacePlatformFilePath(workspaceDir, WORKSPACE_PUSH_PROVENANCE_FILE, chatContextRoot));
    return true;
  } catch (error) {
    return isMissingFileError(error);
  }
}

export async function writeWorkspacePushProvenance(
  workspaceDir: string,
  entries: {
    project: WorkspacePushProvenanceEntry[];
    chatContext: WorkspacePushProvenanceEntry[];
  },
  sandboxIdentity: { name: string; runtimeSessionId: string },
  chatContextRoot?: string | null,
): Promise<boolean> {
  const sorted = (values: WorkspacePushProvenanceEntry[]) =>
    [...values].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifest: WorkspacePushProvenanceManifest = {
    version: WORKSPACE_PUSH_PROVENANCE_VERSION,
    digestAlgorithm: WORKSPACE_PUSH_DIGEST_ALGORITHM,
    name: sandboxIdentity.name,
    runtimeSessionId: sandboxIdentity.runtimeSessionId,
    roots: [
      { kind: "project", files: sorted(entries.project) },
      { kind: "chat_context", files: sorted(entries.chatContext) },
    ],
  };
  const contents = `${JSON.stringify(manifest)}\n`;
  if (chatContextRoot) {
    let chatContextFd: number | null = null;
    try {
      chatContextFd = await openInitializedChatContextFd(workspaceDir, chatContextRoot);
      writeFileAt(chatContextFd, WORKSPACE_PUSH_PROVENANCE_FILE, contents);
      return true;
    } catch {
      return false;
    } finally {
      if (chatContextFd !== null) closeSync(chatContextFd);
    }
  }
  if (!(await provenanceDirectoryIsSafe(workspaceDir, undefined, true))) return false;
  const manifestPath = resolveWorkspacePlatformFilePath(workspaceDir, WORKSPACE_PUSH_PROVENANCE_FILE);
  const tempPath = `${manifestPath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(contents);
    await handle.close();
    handle = null;
    await rename(tempPath, manifestPath);
    return true;
  } catch {
    await handle?.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    return false;
  }
}
