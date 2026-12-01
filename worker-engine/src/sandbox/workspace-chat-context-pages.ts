// Required chat-context pagination is intentionally stricter than the best-effort
// project pull. Every content page belongs to one immutable sandbox plan and every
// host mutation is undoable until the final page and deletion pass both succeed.
//
// The undo journal is private, host-local scratch. It bounds resident memory to the
// current page/prior file by putting prior bytes on disk before mutation. This is a
// handled-failure transaction, not a crash-atomic transaction: process or machine
// loss can still interrupt the mutation/rollback sequence.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync } from "node:fs";
import { chmod, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type DirectoryIdentity,
  openDirectoryPathAt,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBound,
  replaceFileInDirectoryIfBoundWithIdentity,
  writeFileExclusiveInDirectoryAt,
} from "../agent/directory-fd.ts";
import { MAX_BRIDGE_FILE_BYTES, MAX_WORKSPACE_PULL_DEADLINE_MS, PULL_ENUMERATION_TIMEOUT_MS } from "./bridge-limits.ts";
import { bump } from "./bridge-transfer.ts";
import {
  collectChatContextPullBaseline,
  type WorkspacePullBaselinePolicy,
  type WorkspacePullBaselineScan,
} from "./workspace-pull-baseline.ts";
import type { WorkspacePullArchiveMetadata } from "./workspace-pull-delta.ts";
import { selectWorkspacePullPage } from "./workspace-pull-pagination.ts";

export interface ChatContextPageFile {
  path: string;
  content: Buffer;
}

export interface ChatContextPullPage {
  /** Consumed by this helper so page-sized content buffers can be released. */
  files: ChatContextPageFile[];
  metadata: WorkspacePullArchiveMetadata;
}

export interface ManifestBoundChatContextPullPage extends ChatContextPullPage {
  /** Full immutable manifest paths retained by the first parsed page. */
  manifestPaths: string[];
}

export interface ChatContextPrior<TBinding> {
  content: Buffer;
  /** Caller-owned descriptor/identity binding for the observed host leaf. */
  binding: TBinding;
}

export type ChatContextMutationKind = "write" | "delete";

export interface ChatContextRollbackInput<TPriorBinding, TAppliedBinding> {
  kind: ChatContextMutationKind;
  path: string;
  prior: ChatContextPrior<TPriorBinding> | null;
  /** Caller-owned binding for the content created by the forward mutation. */
  appliedBinding: TAppliedBinding;
}

export type ChatContextPullFailureKind =
  | "invalid_plan"
  | "page_failed"
  | "journal_failed"
  | "root_binding_failed"
  | "write_failed"
  | "delete_failed";

export interface ChatContextPullResult {
  completion: "complete" | "incomplete";
  count: number;
  bytes: number;
  deleted: number;
  pages: number;
  failure: { kind: ChatContextPullFailureKind; path?: string } | null;
  rollbackFailed: boolean;
  /** Directly consumable by the bridge diagnosis histogram. */
  diagnosis: "context_rollback_failed" | "transfer_failed" | "convergence_failed" | null;
  cleanupFailed: boolean;
}

export interface ChatContextJournalOperations {
  createRoot: () => Promise<string>;
  stage: (root: string, index: number, content: Buffer) => Promise<string>;
  write: (root: string, index: number, content: Buffer) => Promise<string>;
  read: (path: string) => Promise<Buffer>;
  cleanup: (root: string) => Promise<void>;
}

async function createPrivateJournalRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "somic-chat-context-journal-"));
  try {
    // Be explicit even when the process umask is permissive.
    await chmod(root, 0o700);
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function writePrivateEntry(root: string, name: string, content: Buffer): Promise<string> {
  const path = join(root, name);
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return path;
}

const stagePrivateEntry = (root: string, index: number, content: Buffer) =>
  writePrivateEntry(root, `${index}.incoming`, content);
const writePrivateJournalEntry = (root: string, index: number, content: Buffer) =>
  writePrivateEntry(root, `${index}.prior`, content);

const DEFAULT_JOURNAL: ChatContextJournalOperations = {
  createRoot: createPrivateJournalRoot,
  stage: stagePrivateEntry,
  write: writePrivateJournalEntry,
  read: readFile,
  cleanup: (root) => rm(root, { recursive: true, force: true }),
};

interface AppliedMutation<TPriorBinding, TAppliedBinding> {
  kind: ChatContextMutationKind;
  path: string;
  priorBinding: TPriorBinding | null;
  priorExisted: boolean;
  journalPath: string;
  priorDigest: string;
  appliedBinding: TAppliedBinding;
}

interface StagedIncomingFile {
  path: string;
  contentPath: string;
  size: number;
  digest: string;
}

const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");

function pageMatchesImmutablePlan(
  page: ChatContextPullPage,
  expected: {
    identity: string;
    count: number;
    indexBefore: number;
    offset: number;
  },
): boolean {
  const metadata = page.metadata;
  const selectedBytes = page.files.reduce((total, file) => total + file.content.byteLength, 0);
  return (
    metadata.manifestComplete &&
    metadata.oversized === 0 &&
    metadata.paginationIdentity === expected.identity &&
    metadata.paginationCount === expected.count &&
    metadata.paginationOffset === expected.offset &&
    metadata.paginationIndex - metadata.selectedCount === expected.indexBefore &&
    metadata.selectedCount === page.files.length &&
    metadata.selectedBytes === selectedBytes &&
    metadata.paginationNextOffset >= metadata.paginationOffset &&
    (!metadata.selectionComplete || metadata.paginationIndex === metadata.paginationCount)
  );
}

function diagnosisFor(failure: ChatContextPullFailureKind, rollbackFailed: boolean) {
  if (rollbackFailed) return "context_rollback_failed" as const;
  return failure === "invalid_plan" || failure === "page_failed"
    ? ("convergence_failed" as const)
    : ("transfer_failed" as const);
}

/**
 * Applies a required chat-context pull using a validated immutable remote plan.
 *
 * All filesystem authority remains with the caller: root checks, descriptor-bound
 * reads/writes/deletes, and identity-bound rollback are injected synchronously. A
 * mutation hook that throws must be atomic (throwing means it made no mutation).
 */
export async function applyPagedChatContextPull<TPriorBinding, TAppliedBinding>(input: {
  initialPage: ChatContextPullPage;
  operationalPlan: { maxRounds: number; maxBytes: number };
  deletionPaths: readonly string[];
  nextPage: (budget: { maxBytes: number; timeoutMs: number }) => Promise<ChatContextPullPage | null>;
  assertRootBound: () => void;
  capturePrior: (path: string) => ChatContextPrior<TPriorBinding> | null;
  writeFile: (file: ChatContextPageFile, prior: ChatContextPrior<TPriorBinding> | null) => TAppliedBinding | null;
  deleteFile: (path: string, prior: ChatContextPrior<TPriorBinding> | null) => TAppliedBinding | null;
  rollback: (mutation: ChatContextRollbackInput<TPriorBinding, TAppliedBinding>) => void;
  startedAtMs?: number;
  now?: () => number;
  journal?: Partial<ChatContextJournalOperations>;
}): Promise<ChatContextPullResult> {
  const journal: ChatContextJournalOperations = { ...DEFAULT_JOURNAL, ...input.journal };
  const applied: AppliedMutation<TPriorBinding, TAppliedBinding>[] = [];
  const staged: StagedIncomingFile[] = [];
  const stagedPaths = new Set<string>();
  let journalRoot: string | null = null;
  let journalIndex = 0;
  let pages = 0;
  let count = 0;
  let bytes = 0;
  let deleted = 0;
  let failure: ChatContextPullResult["failure"] = null;
  let rollbackFailed = false;
  let cleanupFailed = false;
  const now = input.now ?? (() => performance.now());
  const deadlineAtMs = (input.startedAtMs ?? now()) + MAX_WORKSPACE_PULL_DEADLINE_MS;

  const recordAndMutate = async (
    kind: ChatContextMutationKind,
    path: string,
    file?: ChatContextPageFile,
  ): Promise<boolean> => {
    let prior: ChatContextPrior<TPriorBinding> | null;
    try {
      input.assertRootBound();
    } catch {
      failure = { kind: "root_binding_failed", path };
      return false;
    }
    try {
      prior = input.capturePrior(path);
    } catch {
      failure = { kind: kind === "write" ? "write_failed" : "delete_failed", path };
      return false;
    }

    let journalPath: string;
    try {
      // An empty entry is still durably created for a previously absent path,
      // proving journal availability before the corresponding create.
      journalPath = await journal.write(journalRoot as string, journalIndex++, prior?.content ?? Buffer.alloc(0));
    } catch {
      failure = { kind: "journal_failed", path };
      return false;
    }

    try {
      input.assertRootBound();
      const appliedBinding =
        kind === "write" ? input.writeFile(file as ChatContextPageFile, prior) : input.deleteFile(path, prior);
      if (appliedBinding !== null) {
        applied.push({
          kind,
          path,
          priorBinding: prior?.binding ?? null,
          priorExisted: prior !== null,
          journalPath,
          priorDigest: digest(prior?.content ?? Buffer.alloc(0)),
          appliedBinding,
        });
      }
      return true;
    } catch {
      failure = { kind: kind === "write" ? "write_failed" : "delete_failed", path };
      return false;
    }
  };

  try {
    journalRoot = await journal.createRoot();
    const first = input.initialPage.metadata;
    const identity = first.paginationIdentity;
    if (
      !identity ||
      !Number.isSafeInteger(input.operationalPlan.maxRounds) ||
      input.operationalPlan.maxRounds < 1 ||
      !Number.isSafeInteger(input.operationalPlan.maxBytes) ||
      input.operationalPlan.maxBytes < 0
    ) {
      failure = { kind: "invalid_plan" };
    } else {
      let expectedIndex = 0;
      let expectedOffset = 0;
      let page: ChatContextPullPage | null = input.initialPage;
      while (page && !failure) {
        if (now() >= deadlineAtMs) {
          failure = { kind: "page_failed" };
          break;
        }
        if (
          pages >= input.operationalPlan.maxRounds ||
          !pageMatchesImmutablePlan(page, {
            identity,
            count: first.paginationCount,
            indexBefore: expectedIndex,
            offset: expectedOffset,
          }) ||
          bytes + page.metadata.selectedBytes > input.operationalPlan.maxBytes
        ) {
          failure = { kind: "invalid_plan" };
          break;
        }

        const metadata = page.metadata;
        // Validate and stage the complete immutable plan before touching the
        // user's tree. Destructively consuming each page releases its buffers.
        while (page.files.length > 0 && !failure) {
          const file = page.files.shift();
          if (!file || stagedPaths.has(file.path)) {
            failure = { kind: "invalid_plan", path: file?.path };
            break;
          }
          try {
            const contentPath = await journal.stage(journalRoot, staged.length, file.content);
            staged.push({ path: file.path, contentPath, size: file.content.byteLength, digest: digest(file.content) });
            stagedPaths.add(file.path);
            bytes += file.content.byteLength;
          } catch {
            failure = { kind: "journal_failed", path: file.path };
          }
        }
        pages++;
        expectedIndex = metadata.paginationIndex;
        expectedOffset = metadata.paginationNextOffset;
        const complete = metadata.selectionComplete;
        page = null;
        if (failure || complete) break;
        try {
          const remainingMs = deadlineAtMs - now();
          if (remainingMs <= 0) {
            failure = { kind: "page_failed" };
            break;
          }
          page = await input.nextPage({
            maxBytes: input.operationalPlan.maxBytes - bytes,
            timeoutMs: Math.min(PULL_ENUMERATION_TIMEOUT_MS, remainingMs),
          });
        } catch {
          failure = { kind: "page_failed" };
          break;
        }
        if (!page || now() >= deadlineAtMs) failure = { kind: "page_failed" };
      }

      if (!failure && expectedIndex !== first.paginationCount) failure = { kind: "invalid_plan" };

      // Commit only after every complete immutable plan has been staged. Each
      // mutation gets its own prior-content journal record first.
      if (!failure) {
        for (const file of staged) {
          let content: Buffer;
          try {
            content = await journal.read(file.contentPath);
          } catch {
            failure = { kind: "journal_failed", path: file.path };
            break;
          }
          if (
            content.byteLength !== file.size ||
            digest(content) !== file.digest ||
            !(await recordAndMutate("write", file.path, { path: file.path, content }))
          ) {
            if (!failure) failure = { kind: "journal_failed", path: file.path };
            break;
          }
          count++;
        }
      }

      // Deletions are authorized only after the complete plan and all writes.
      if (!failure) {
        for (const path of input.deletionPaths) {
          if (stagedPaths.has(path)) {
            failure = { kind: "invalid_plan", path };
            break;
          }
          if (!(await recordAndMutate("delete", path))) break;
          deleted++;
        }
      }
    }

    if (failure) {
      for (const mutation of applied.reverse()) {
        try {
          const content = await journal.read(mutation.journalPath);
          if (digest(content) !== mutation.priorDigest) throw new Error("chat context rollback journal changed");
          input.assertRootBound();
          input.rollback({
            kind: mutation.kind,
            path: mutation.path,
            prior: mutation.priorExisted ? { content, binding: mutation.priorBinding as TPriorBinding } : null,
            appliedBinding: mutation.appliedBinding,
          });
        } catch {
          rollbackFailed = true;
        }
      }
    }
  } catch {
    failure ??= { kind: "journal_failed" };
  } finally {
    if (journalRoot !== null) {
      try {
        await journal.cleanup(journalRoot);
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (failure) {
    return {
      completion: "incomplete",
      count: 0,
      bytes: 0,
      deleted: 0,
      pages,
      failure,
      rollbackFailed,
      diagnosis: diagnosisFor(failure.kind, rollbackFailed),
      cleanupFailed,
    };
  }
  return {
    completion: "complete",
    count,
    bytes,
    deleted,
    pages,
    failure: null,
    rollbackFailed: false,
    diagnosis: null,
    cleanupFailed,
  };
}

type DescriptorAppliedBinding = { kind: "written"; identity: DirectoryIdentity; content: Buffer } | { kind: "deleted" };

function parentPath(path: string): string | null {
  const parent = dirname(path);
  return parent === "." ? null : parent;
}

function assertRetainedRootPathBound(rootFd: number, rootPath: string): void {
  const retained = fstatSync(rootFd);
  const current = lstatSync(rootPath);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    current.dev !== retained.dev ||
    current.ino !== retained.ino
  ) {
    throw new Error("chat context root path changed during transfer");
  }
}

/** Descriptor-bound production adapter around the generic staged transaction. */
export async function applyDescriptorBoundPagedChatContextPull(input: {
  contextRootFd: number;
  contextRootPath: string;
  initialPage: ManifestBoundChatContextPullPage;
  operationalPlan: { maxRounds: number; maxBytes: number };
  nextPage: (budget: { maxBytes: number; timeoutMs: number }) => Promise<ChatContextPullPage | null>;
  /** Push-time, policy-authorized deletions; never inferred from the pull-start tree. */
  deletionPaths: readonly string[];
  /** Pull-start facts for retained paths, overridden by push-time facts for deletions. */
  expectedBaselineByPath: ReadonlyMap<string, { size: number; digest: string }>;
  skipped: Record<string, number>;
  policy: WorkspacePullBaselinePolicy;
  startedAtMs?: number;
  now?: () => number;
  journal?: Partial<ChatContextJournalOperations>;
  assertWriteAllowed?: () => void;
}): Promise<ChatContextPullResult & { baseline: WorkspacePullBaselineScan }> {
  assertRetainedRootPathBound(input.contextRootFd, input.contextRootPath);
  const baseline = collectChatContextPullBaseline(input.contextRootFd, input.skipped, input.policy);
  if (!baseline.selectionComplete || !input.initialPage.metadata.manifestComplete) {
    return {
      completion: "incomplete",
      count: 0,
      bytes: 0,
      deleted: 0,
      pages: 0,
      failure: { kind: "invalid_plan" },
      rollbackFailed: false,
      diagnosis: "convergence_failed",
      cleanupFailed: false,
      baseline,
    };
  }
  const manifestPaths = new Set(input.initialPage.manifestPaths);
  const deletionPaths = [...input.deletionPaths];
  if (
    manifestPaths.size !== input.initialPage.manifestPaths.length ||
    manifestPaths.size !== input.initialPage.metadata.manifestCount ||
    new Set(deletionPaths).size !== deletionPaths.length ||
    deletionPaths.some((path) => manifestPaths.has(path) || !input.expectedBaselineByPath.has(path))
  ) {
    return {
      completion: "incomplete",
      count: 0,
      bytes: 0,
      deleted: 0,
      pages: 0,
      failure: { kind: "invalid_plan" },
      rollbackFailed: false,
      diagnosis: "convergence_failed",
      cleanupFailed: false,
      baseline,
    };
  }
  const capturePrior = (path: string): ChatContextPrior<DirectoryIdentity> | null => {
    const expected = input.expectedBaselineByPath.get(path);
    const current = readFileAtBoundedResult(input.contextRootFd, path, MAX_BRIDGE_FILE_BYTES);
    if (!expected) {
      if (current.kind !== "absent") throw new Error("chat context path appeared during pull");
      return null;
    }
    if (current.kind !== "data") throw new Error("chat context destination is not a trusted regular file");
    if (current.data.byteLength !== expected.size || digest(current.data) !== expected.digest) {
      throw new Error("chat context path changed during pull");
    }
    return { content: current.data, binding: current.identity };
  };
  const result = await applyPagedChatContextPull<DirectoryIdentity, DescriptorAppliedBinding>({
    initialPage: input.initialPage,
    operationalPlan: input.operationalPlan,
    deletionPaths,
    nextPage: input.nextPage,
    assertRootBound: () => {
      // If authority is lost mid-rollback, leave applied files for the new authority holder instead of mutating them.
      input.assertWriteAllowed?.();
      assertRetainedRootPathBound(input.contextRootFd, input.contextRootPath);
    },
    capturePrior,
    writeFile: (file, prior) => {
      if (prior?.content.equals(file.content)) return null;
      const parentFd = openDirectoryPathAt(input.contextRootFd, parentPath(file.path));
      try {
        const identity = prior
          ? replaceFileInDirectoryIfBoundWithIdentity(
              parentFd,
              basename(file.path),
              prior.binding,
              prior.content,
              file.content,
            )
          : writeFileExclusiveInDirectoryAt(parentFd, basename(file.path), file.content);
        return { kind: "written", identity, content: file.content };
      } finally {
        closeSync(parentFd);
      }
    },
    deleteFile: (path, prior) => {
      if (!prior) return null;
      const expected = input.expectedBaselineByPath.get(path);
      if (!expected || prior.content.byteLength !== expected.size || digest(prior.content) !== expected.digest) {
        throw new Error("chat context deletion candidate changed since push");
      }
      const parentFd = openDirectoryPathAt(input.contextRootFd, parentPath(path));
      try {
        if (!replaceFileInDirectoryIfBound(parentFd, basename(path), prior.binding, prior.content, null)) {
          throw new Error("chat context deletion candidate changed");
        }
        return { kind: "deleted" };
      } finally {
        closeSync(parentFd);
      }
    },
    rollback: (mutation) => {
      const parentFd = openDirectoryPathAt(input.contextRootFd, parentPath(mutation.path));
      try {
        if (mutation.appliedBinding.kind === "written") {
          if (
            !replaceFileInDirectoryIfBound(
              parentFd,
              basename(mutation.path),
              mutation.appliedBinding.identity,
              mutation.appliedBinding.content,
              mutation.prior?.content ?? null,
            )
          ) {
            throw new Error("chat context replacement changed before rollback");
          }
        } else if (mutation.prior) {
          writeFileExclusiveInDirectoryAt(parentFd, basename(mutation.path), mutation.prior.content);
        }
      } finally {
        closeSync(parentFd);
      }
    },
    startedAtMs: input.startedAtMs,
    now: input.now,
    journal: input.journal,
  });
  return { ...result, baseline };
}

export interface ChatContextPushWrite {
  /** Chat-context-relative path used for diagnosis and receipts. */
  path: string;
  /** Server-derived absolute sandbox target used only for the remote write. */
  destinationPath: string;
  content: Buffer;
}

/**
 * Pushes one frozen digest plan in bounded pages. The final digest-only scan is
 * an equality check, never a source for another transfer plan.
 */
export async function pushImmutablePagedChatContext(input: {
  contextRootFd: number;
  sandboxDestination: string;
  transferLimits: { maxFiles: number; maxBytes: number };
  trustedDigests?: ReadonlyMap<string, string>;
  skipped: Record<string, number>;
  policy: WorkspacePullBaselinePolicy;
  writePage: (
    files: readonly ChatContextPushWrite[],
  ) => Promise<{ count: number; bytes: number; failedPaths: string[] }>;
  startedAtMs?: number;
  now?: () => number;
}): Promise<{
  baseline: WorkspacePullBaselineScan;
  count: number;
  bytes: number;
  failedPaths: string[];
  selectionComplete: boolean;
}> {
  const now = input.now ?? (() => performance.now());
  const deadlineAtMs = (input.startedAtMs ?? now()) + MAX_WORKSPACE_PULL_DEADLINE_MS;
  const baseline = collectChatContextPullBaseline(input.contextRootFd, input.skipped, input.policy);
  if (!baseline.selectionComplete) return { baseline, count: 0, bytes: 0, failedPaths: [], selectionComplete: false };
  const pending = baseline.files.filter((file) => {
    if (input.trustedDigests?.get(file.path) !== file.digest) return true;
    bump(input.skipped, "digest_match");
    return false;
  });
  let index = 0;
  let count = 0;
  let bytes = 0;
  const failedPaths: string[] = [];
  while (index < pending.length) {
    if (now() >= deadlineAtMs) return { baseline, count, bytes, failedPaths, selectionComplete: false };
    const page = selectWorkspacePullPage(pending, index, input.transferLimits);
    if (page.length === 0) return { baseline, count, bytes, failedPaths, selectionComplete: false };
    const writes: ChatContextPushWrite[] = [];
    for (const planned of page) {
      const current = readFileAtBoundedResult(input.contextRootFd, planned.path, MAX_BRIDGE_FILE_BYTES);
      if (
        current.kind !== "data" ||
        current.data.byteLength !== planned.size ||
        digest(current.data) !== planned.digest
      ) {
        failedPaths.push(planned.path);
        return { baseline, count, bytes, failedPaths, selectionComplete: false };
      }
      writes.push({
        path: planned.path,
        destinationPath: join(input.sandboxDestination, planned.path),
        content: current.data,
      });
    }
    let written: { count: number; bytes: number; failedPaths: string[] };
    try {
      written = await input.writePage(writes);
    } catch {
      failedPaths.push(...page.map((file) => file.path));
      return { baseline, count, bytes, failedPaths, selectionComplete: false };
    }
    count += written.count;
    bytes += written.bytes;
    failedPaths.push(...written.failedPaths);
    if (written.failedPaths.length > 0 || written.count !== writes.length) {
      return { baseline, count, bytes, failedPaths, selectionComplete: false };
    }
    index += page.length;
  }
  if (now() >= deadlineAtMs) return { baseline, count, bytes, failedPaths, selectionComplete: false };
  const reconciled = collectChatContextPullBaseline(input.contextRootFd, input.skipped, input.policy);
  const selectionComplete =
    reconciled.selectionComplete &&
    reconciled.files.length === baseline.files.length &&
    reconciled.files.every((file, index) => {
      const planned = baseline.files[index];
      return planned?.path === file.path && planned.size === file.size && planned.digest === file.digest;
    });
  return { baseline, count, bytes, failedPaths, selectionComplete };
}
