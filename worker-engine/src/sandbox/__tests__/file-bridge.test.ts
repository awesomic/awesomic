import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { publishTestChatContext } from "../../agent/__tests__/chat-context-fixture.ts";
import { resolveChatContextRoot } from "../../agent/chat-context.ts";
import { LEGACY_PROVIDER_STATE_ROOT } from "../../agent/providers/provider-state-paths.ts";
import { createTurnTimingMarks } from "../../agent/turn-timing.ts";
import { WORKSPACE_APPS_FILE } from "../../agent/workspace-apps.ts";
import { compileWorkspaceIgnoreEntries, NO_WORKSPACE_IGNORE_RULES } from "../../agent/workspace-ignore-rules.ts";
import {
  buildWorkspaceRecoveredKeptNotice,
  buildWorkspaceRecoveredUnverifiedNotice,
} from "../../agent/workspace-pull-truncation-notice.ts";
import { buildPostProviderWorkspaceReceipt } from "../../queue/post-provider-settlement.ts";
import { startSandboxWorkspaceSeed } from "../../queue/sandbox-workspace-seed.ts";
import {
  recoveryHistoryLoader,
  recoverySandboxRoots,
  SettlementRecoveryHistoryUnavailableError,
  settlementRecoveryPullOptions,
} from "../../queue/settlement-recovery.ts";
import { overrideLogLevelForTest } from "../../shared/logger.ts";
import { foldProjectPath } from "../../workspace-rollout/workspace-project-files-projection.ts";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import {
  WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE,
  WorkspaceBridgeContextIncompleteError,
} from "../bridge-diagnosis.ts";
import {
  MAX_BRIDGE_DIRECTORIES,
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_SCANNED_ENTRIES,
  MAX_BRIDGE_TOTAL_BYTES,
  MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
  MAX_WORKSPACE_PULL_DEADLINE_MS,
  PULL_ENUMERATION_TIMEOUT_MS,
} from "../bridge-limits.ts";
import { MAX_SANDBOX_WRITE_BATCH_BYTES, writeSandboxFilesInBatches } from "../bridge-transfer.ts";
import {
  classifyWorkspacePushFile,
  computeHostDeletions,
  isWorkspaceBridgeDeletionSelectionComplete,
  isWorkspacePullPathAllowed,
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  normalizeFindPath,
  parseWorkspacePullManifest,
  parseWorkspacePullManifestEntries,
  parseWorkspacePullTar,
  parseWorkspacePushProvenance,
  pullWorkspaceFromSandbox,
  pushWorkspaceToSandbox,
  restorePersistentWorkspaceToSandbox,
  serializeWorkspacePullBaseline,
  WORKSPACE_BRIDGE_ROOT_KINDS,
  WORKSPACE_PUSH_DIGEST_ALGORITHM,
  WORKSPACE_PUSH_PROVENANCE_FILE,
  WORKSPACE_PUSH_PROVENANCE_MAX_BYTES,
  WORKSPACE_PUSH_PROVENANCE_VERSION,
  type WorkspaceBridgeDeletionBaseline,
  type WorkspaceBridgeFailedPath,
  type WorkspaceBridgeRootKind,
} from "../file-bridge.ts";
import { PROJECT_DRIVE_RECORD_VERSION, resolveProjectDriveRecordPath } from "../project-drive.ts";
import { PROJECT_DRIVE_OPS_SCRIPT } from "../project-vm-drive-ops.ts";
import type { WorkspaceBaselineLostHistoryLoader } from "../workspace-baseline-lost-recovery.ts";
import {
  WORKSPACE_PULL_ARCHIVE_SCRIPT,
  WORKSPACE_PULL_BASELINE_VERSION,
  WORKSPACE_PULL_PAGE_SCRIPT,
} from "../workspace-pull-archive-script.ts";
import { workspacePullBaselineHasPath } from "../workspace-pull-baseline.ts";
import { runWorkspacePullConvergence } from "../workspace-pull-convergence.ts";
import {
  buildWorkspacePullProvenanceEntries,
  parseWorkspacePullArchiveMetadata,
  workspacePullArchiveMetadataBinds,
} from "../workspace-pull-delta.ts";
import {
  createWorkspacePullPaginationState,
  pullSandboxRootPage,
  workspacePullOperationalPlan,
} from "../workspace-pull-pagination.ts";
import { saveWorkspacePushBaseline } from "../workspace-push-baseline-store.ts";
import {
  detectBothSidesChanged,
  type ParsedWorkspacePushProvenance,
  removeHostDeletedProvenanceFiles,
} from "../workspace-push-provenance.ts";
import {
  WORKSPACE_PULL_UNCHANGED_SINCE_PUSH,
  WorkspaceStaleBaseGuard,
  WorkspaceStaleBaseOverwriteError,
} from "../workspace-stale-base-guard.ts";

const TEST_BRIDGE_MAX_FILES = 64;
const TEST_BRIDGE_STAGE_BYTES = 300 * 1024 * 1024;
const TEST_BRIDGE_LIMITS = { maxFiles: TEST_BRIDGE_MAX_FILES, maxBytes: TEST_BRIDGE_STAGE_BYTES } as const;

const sha256Hex = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

function captureStructuredLogs() {
  const lines: Array<{ level: string; msg: string; path?: string }> = [];
  const capture = (chunk: string | Uint8Array) => {
    try {
      lines.push(JSON.parse(String(chunk).trim()));
    } catch {
      // Ignore non-JSON output from unrelated test activity.
    }
    return true;
  };
  const stderr = spyOn(process.stderr, "write").mockImplementation(capture as typeof process.stderr.write);
  const stdout = spyOn(process.stdout, "write").mockImplementation(capture as typeof process.stdout.write);
  return {
    lines,
    restore() {
      stderr.mockRestore();
      stdout.mockRestore();
    },
  };
}
const digestsMustNotBeRead: WorkspaceBaselineLostHistoryLoader = async () => {
  throw new Error("a recovery with a stored baseline must not read Files digests");
};
/**
 * A Files history as `listRecoveryPathHistories` returns it: `pushable` bytes
 * are the version current at turn start and later ones; `older` versions are
 * restorable but could not have been pushed. Records each requested path list.
 */
function filesHistory(spec: Record<string, { pushable: string[]; older?: string[] }>) {
  const requested: string[][] = [];
  const histories = new Map(
    Object.entries(spec).map(([path, { pushable, older = [] }]) => [
      foldProjectPath(path),
      {
        pushable: new Set(pushable.map((text) => sha256Hex(text))),
        restorable: new Set([...pushable, ...older].map((text) => sha256Hex(text))),
      },
    ]),
  );
  const load: WorkspaceBaselineLostHistoryLoader = async (paths) => {
    requested.push([...paths].sort());
    return histories;
  };
  return { load, requested };
}

function manifestEntry(path: string, content: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.from(`${path}\0${bytes.byteLength}\0${sha256Hex(bytes)}\0`);
}

function v4PaginationMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 4,
    archivePath: `/tmp/.somic-pull-${"a".repeat(32)}.tar`,
    archiveBytes: 1024,
    manifestPath: `/tmp/.somic-pull-${"a".repeat(32)}.manifest`,
    manifestBytes: 100,
    manifestCount: 2,
    manifestComplete: true,
    manifestEntryCap: 0,
    manifestBytesCap: 0,
    selectedCount: 1,
    selectedBytes: 4,
    directoryCount: 0,
    directoryCap: 0,
    selectionComplete: false,
    oversized: 0,
    fileCountCap: 1,
    totalCap: 0,
    baselineIdentity: null,
    hashAlgorithm: "sha256sum",
    manifestDigestComplete: true,
    paginationIdentity: "b".repeat(32),
    paginationOffset: 10,
    paginationNextOffset: 20,
    paginationCount: 2,
    paginationIndex: 1,
    ...overrides,
  };
}

describe("parseWorkspacePullArchiveMetadata v4 pagination", () => {
  test("retains every bound pagination identity, cursor, count, and index field", () => {
    expect(parseWorkspacePullArchiveMetadata(JSON.stringify(v4PaginationMetadata()))).toMatchObject({
      paginationIdentity: "b".repeat(32),
      paginationOffset: 10,
      paginationNextOffset: 20,
      paginationCount: 2,
      paginationIndex: 1,
    });
  });

  test("rejects premature completion and a non-advancing selected-page cursor", () => {
    expect(
      parseWorkspacePullArchiveMetadata(
        JSON.stringify(v4PaginationMetadata({ selectionComplete: true, fileCountCap: 0 })),
      ),
    ).toBeNull();
    expect(
      parseWorkspacePullArchiveMetadata(JSON.stringify(v4PaginationMetadata({ paginationNextOffset: 10 }))),
    ).toBeNull();
  });

  test("binds a resumed page to the original plan count and prior index", () => {
    const metadata = parseWorkspacePullArchiveMetadata(JSON.stringify(v4PaginationMetadata()));
    if (!metadata) throw new Error("expected valid v4 pagination metadata");
    expect(
      workspacePullArchiveMetadataBinds(metadata, {
        archivePath: metadata.archivePath,
        manifestPath: metadata.manifestPath,
        baselineIdentity: null,
        paginationIdentity: metadata.paginationIdentity,
        paginationOffset: 10,
        paginationCount: 3,
        paginationIndex: 0,
        maxFiles: MAX_BRIDGE_FILES,
        maxBytes: MAX_BRIDGE_TOTAL_BYTES,
      }),
    ).toBe(false);
  });

  test("rejects metadata above the project directory cap", () => {
    expect(
      parseWorkspacePullArchiveMetadata(
        JSON.stringify(v4PaginationMetadata({ directoryCount: MAX_BRIDGE_DIRECTORIES + 1 })),
      ),
    ).toBeNull();
  });
});

describe("parseWorkspacePullManifest", () => {
  test("accepts bounded NUL-delimited path, size, and digest entries independently of transferred content", () => {
    const raw = Buffer.concat([manifestEntry("assets/app.js", "app"), manifestEntry("index.html", "html")]);
    expect(parseWorkspacePullManifest(raw, "project")).toEqual(["assets/app.js", "index.html"]);
    expect(parseWorkspacePullManifestEntries(raw, "project")).toEqual({
      ok: true,
      entries: [
        { path: "assets/app.js", size: 3, digest: sha256Hex("app") },
        { path: "index.html", size: 4, digest: sha256Hex("html") },
      ],
    });
  });

  test.each([
    ["unsafe traversal", manifestEntry("../escape.txt", "x"), "manifest_path_disallowed"],
    [
      "duplicate",
      Buffer.concat([manifestEntry("index.html", "x"), manifestEntry("index.html", "x")]),
      "manifest_malformed",
    ],
    ["embedded empty field", Buffer.from(`index.html\0\0${"a".repeat(64)}\0`), "manifest_malformed"],
    [
      "invalid UTF-8",
      Buffer.concat([Buffer.from([0x66, 0x6f, 0x80, 0]), Buffer.from(`1\0${"a".repeat(64)}\0`)]),
      "manifest_malformed",
    ],
    ["invalid size", Buffer.from(`index.html\0${"1.5"}\0${"a".repeat(64)}\0`), "manifest_malformed"],
    ["invalid digest", Buffer.from(`index.html\0${1}\0not-a-digest\0`), "manifest_malformed"],
  ] as const)("rejects the whole manifest for %s", (_name, raw, reason) => {
    expect(parseWorkspacePullManifest(raw, "project")).toBeNull();
    expect(parseWorkspacePullManifestEntries(raw, "project")).toEqual({ ok: false, reason });
  });

  test("rejects manifests over the byte or entry bounds", () => {
    expect(parseWorkspacePullManifest(Buffer.alloc(MAX_WORKSPACE_PULL_MANIFEST_BYTES + 1), "project")).toBeNull();
    const tooMany = Buffer.concat(
      Array.from({ length: MAX_WORKSPACE_PULL_MANIFEST_ENTRIES + 1 }, (_, index) => manifestEntry(`f-${index}`, "")),
    );
    expect(parseWorkspacePullManifest(tooMany, "project")).toBeNull();
  }, 30_000);

  test("accepts a project-owned path under a formerly reserved root", () => {
    expect(parseWorkspacePullManifest(manifestEntry(".somic-provider-state/notes.txt", "x"), "project")).toEqual([
      ".somic-provider-state/notes.txt",
    ]);
  });
});

describe("serializeWorkspacePullBaseline", () => {
  test("records path, size, SHA-256, root kind, entry count, and a fresh trust identity", () => {
    const identity = "a".repeat(32);
    const baseline = serializeWorkspacePullBaseline({
      rootKind: "task_project",
      identity,
      files: [
        { path: "index.html", content: Buffer.from("html") },
        { path: "assets/app.js", content: Buffer.from("app") },
      ],
    });

    expect(baseline?.toString()).toBe(
      `${WORKSPACE_PULL_BASELINE_VERSION}\0${identity}\0task_project\0${2}\0` +
        `assets/app.js\0${3}\0${sha256Hex("app")}\0` +
        `index.html\0${4}\0${sha256Hex("html")}\0`,
    );
  });

  test("orders paths by UTF-8 bytes so the sandbox's LC_ALL=C byte-order merge accepts the baseline", () => {
    const identity = "b".repeat(32);
    // UTF-16 sorts the emoji (lead surrogate 0xD83D) before the private-use
    // char (0xF8FF); UTF-8 bytes (f0 9f 98 80 vs ef a3 bf) sort the other way.
    const privateUse = "\uF8FF.txt";
    const emoji = "\u{1F600}.txt";
    const baseline = serializeWorkspacePullBaseline({
      rootKind: "project",
      identity,
      files: [
        { path: emoji, content: Buffer.from("grin") },
        { path: privateUse, content: Buffer.from("pua") },
      ],
    });

    expect(baseline?.toString()).toBe(
      `${WORKSPACE_PULL_BASELINE_VERSION}\0${identity}\0project\0${2}\0` +
        `${privateUse}\0${3}\0${sha256Hex("pua")}\0` +
        `${emoji}\0${4}\0${sha256Hex("grin")}\0`,
    );
  });

  test("refuses an invalid identity instead of producing a trusted baseline", () => {
    expect(
      serializeWorkspacePullBaseline({
        rootKind: "project",
        identity: "caller-controlled",
        files: [{ path: "index.html", content: Buffer.from("html") }],
      }),
    ).toBeNull();
  });
});

describe("workspacePullBaselineHasPath", () => {
  test("finds every member of a UTF-8 byte-ordered baseline", () => {
    const entry = (path: string) => ({ path, size: 1, digest: "a".repeat(64) });
    // UTF-8 byte order: U+F8FF (ef a3 bf) sorts before the emoji (f0 9f 98 80),
    // the reverse of their UTF-16 code-unit order.
    const files = [entry("a.txt"), entry("\uF8FF.txt"), entry("\u{1F600}.txt")];

    for (const file of files) expect(workspacePullBaselineHasPath(files, file.path)).toBe(true);
    expect(workspacePullBaselineHasPath(files, "missing.txt")).toBe(false);
  });
});

describe("runWorkspacePullConvergence", () => {
  test("retains applied bytes and marks a rejected later-round request structurally incomplete", async () => {
    const skipped: Record<string, number> = {};
    const changedPaths: string[] = [];
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const initialPull = {
      files: [{ path: "generated.txt", content: Buffer.from("safe") }],
      metadata: { manifestComplete: true, oversized: 0, selectionComplete: false },
    };

    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull,
      priorByPath: new Map(),
      baselineFiles: [],
      skipped,
      changedPaths,
      failedPaths,
      writeFile() {},
      nextPull: async () => {
        throw new Error("later pull rejected");
      },
    });

    expect(result).toMatchObject({ count: 1, bytes: 4, rounds: 1, laterRoundIncomplete: true });
    expect(changedPaths).toEqual(["generated.txt"]);
    expect(failedPaths).toEqual([]);
    expect(skipped.convergence_failed).toBe(1);
  });

  test("a resend of the pull's own round-1 write is not a sibling-chat conflict", async () => {
    // The stale-base guard compares the bytes on disk against the digest this
    // turn PUSHED. On a legitimate cross-round resend the prior it sees is the
    // pull's own round-1 write, not the pre-pull snapshot, so the comparison is
    // against content the agent itself just produced. Flagging that as "another
    // chat changed this file" is a false positive: no sibling chat is involved,
    // and the refusal also lands in `failedPaths`, which withholds every
    // host-side project deletion for the whole turn.
    const root = await mkdtemp(join(tmpdir(), "bridge-convergence-stale-base-"));
    const rootFd = openSync(root, "r");
    const skipped: Record<string, number> = {};
    const changedPaths: string[] = [];
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const pushed = Buffer.from("pushed-by-this-turn");
    const pushDigest = sha256Hex(pushed);
    writeFileSync(join(root, "page.tsx"), pushed);

    const rounds = [
      {
        files: [{ path: "page.tsx", content: Buffer.from("agent-round-1") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      {
        files: [{ path: "page.tsx", content: Buffer.from("agent-round-2") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
      },
    ];

    const conflicts: string[] = [];
    const guard = new WorkspaceStaleBaseGuard(new Map([["page.tsx", pushDigest]]), true, NO_WORKSPACE_IGNORE_RULES);
    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      // The pre-pull snapshot: what this turn pushed, matching `pushDigest`.
      priorByPath: new Map([["page.tsx", { path: "page.tsx", content: pushed, identity: { dev: 1, ino: 1 } }]]),
      baselineFiles: [{ path: "page.tsx", size: pushed.byteLength, digest: pushDigest }],
      skipped,
      changedPaths,
      failedPaths,
      writeFile(_rootFd, file, prior) {
        // The PRODUCTION guard, not a re-implementation of its rule: a test that
        // restates the check cannot catch a bug in the check.
        if (guard.conflicts(file.path, prior?.content)) {
          conflicts.push(file.path);
          throw new WorkspaceStaleBaseOverwriteError(file.path);
        }
        writeFileSync(join(root, file.path), file.content);
        guard.recordSuccessfulWrite(file.path, file.content);
      },
      nextPull: async () => rounds[1] as (typeof rounds)[number],
    });

    // Round 2 re-reads round 1's own bytes as `prior`; only a real sibling write
    // may raise a conflict here.
    expect(conflicts).toEqual([]);
    expect(failedPaths).toEqual([]);
    expect(readFileSync(join(root, "page.tsx")).toString()).toBe("agent-round-2");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  /**
   * The bridge's write rule, reached through the PRODUCTION guard: the later
   * save wins and is named, an untouched resend keeps the sibling's change, and
   * only a lost exclusive create is refused.
   */
  const lastSaveWinsWriter =
    (root: string, guard: WorkspaceStaleBaseGuard, overwritten: Set<string>) =>
    (_rootFd: number, file: { path: string; content: Buffer }, prior?: { content: Buffer }) => {
      const changedElsewhere = guard.conflicts(file.path, prior?.content);
      if (changedElsewhere && guard.unchangedSincePush(file.path, file.content)) {
        return WORKSPACE_PULL_UNCHANGED_SINCE_PUSH;
      }
      try {
        writeFileSync(join(root, file.path), file.content, prior ? {} : { flag: "wx" });
      } catch (error) {
        if (guard.conflictsAfterWriteFailure(file.path, error, prior !== undefined)) {
          throw new WorkspaceStaleBaseOverwriteError(file.path);
        }
        throw error;
      }
      guard.recordSuccessfulWrite(file.path, file.content);
      if (changedElsewhere && !prior?.content.equals(file.content)) overwritten.add(file.path);
      return undefined;
    };

  const twoRounds = (path: string) => [
    {
      files: [{ path, content: Buffer.from("agent-round-1") }],
      metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
    },
    {
      files: [{ path, content: Buffer.from("agent-round-2") }],
      metadata: { manifestComplete: true, oversized: 0, selectionComplete: true as boolean },
    },
  ];

  test("a sibling edit between convergence rounds is saved over and named", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-between-round-edit-"));
    const rootFd = openSync(root, "r");
    const pushed = Buffer.from("pushed");
    writeFileSync(join(root, "shared.tsx"), pushed);
    const guard = new WorkspaceStaleBaseGuard(
      new Map([["shared.tsx", sha256Hex(pushed)]]),
      true,
      NO_WORKSPACE_IGNORE_RULES,
    );
    const overwritten = new Set<string>();
    const rounds = twoRounds("shared.tsx");

    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      priorByPath: new Map([["shared.tsx", { path: "shared.tsx", content: pushed, identity: { dev: 1, ino: 1 } }]]),
      baselineFiles: [{ path: "shared.tsx", size: pushed.byteLength, digest: sha256Hex(pushed) }],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile: lastSaveWinsWriter(root, guard, overwritten),
      nextPull: async () => {
        writeFileSync(join(root, "shared.tsx"), "sibling wrote between rounds");
        return rounds[1] as (typeof rounds)[number];
      },
    });

    expect([...overwritten]).toEqual(["shared.tsx"]);
    expect(readFileSync(join(root, "shared.tsx")).toString()).toBe("agent-round-2");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("a sibling deletion between convergence rounds is saved over and named", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-between-round-delete-"));
    const rootFd = openSync(root, "r");
    const pushed = Buffer.from("pushed");
    writeFileSync(join(root, "shared.tsx"), pushed);
    const guard = new WorkspaceStaleBaseGuard(
      new Map([["shared.tsx", sha256Hex(pushed)]]),
      true,
      NO_WORKSPACE_IGNORE_RULES,
    );
    const overwritten = new Set<string>();
    const rounds = twoRounds("shared.tsx");

    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      priorByPath: new Map([["shared.tsx", { path: "shared.tsx", content: pushed, identity: { dev: 1, ino: 1 } }]]),
      baselineFiles: [{ path: "shared.tsx", size: pushed.byteLength, digest: sha256Hex(pushed) }],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile: lastSaveWinsWriter(root, guard, overwritten),
      nextPull: async () => {
        await unlink(join(root, "shared.tsx"));
        return rounds[1] as (typeof rounds)[number];
      },
    });

    expect([...overwritten]).toEqual(["shared.tsx"]);
    expect(readFileSync(join(root, "shared.tsx")).toString()).toBe("agent-round-2");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("saving over a sibling's edit does not enter failedPaths, so the turn keeps its deletions", async () => {
    // One project entry in `failedPaths` flips `projectDeletionComplete` false
    // in `file-bridge.ts`, withholding EVERY host-side deletion for the turn.
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-deletions-"));
    const rootFd = openSync(root, "r");
    const skipped: Record<string, number> = {};
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const pushed = Buffer.from("pushed");
    const sibling = Buffer.from("sibling wrote this");
    writeFileSync(join(root, "shared.tsx"), sibling);
    const guard = new WorkspaceStaleBaseGuard(
      new Map([["shared.tsx", sha256Hex(pushed)]]),
      true,
      NO_WORKSPACE_IGNORE_RULES,
    );
    const overwritten = new Set<string>();

    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: {
        files: [{ path: "shared.tsx", content: Buffer.from("agent edit") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
      },
      priorByPath: new Map([["shared.tsx", { path: "shared.tsx", content: sibling, identity: { dev: 1, ino: 2 } }]]),
      baselineFiles: [],
      skipped,
      changedPaths: [],
      failedPaths,
      writeFile: lastSaveWinsWriter(root, guard, overwritten),
      // One round: the pull is already selection-complete.
      nextPull: async () => null,
    });

    expect(failedPaths).toEqual([]);
    expect(skipped.transfer_failed).toBeUndefined();
    expect([...overwritten]).toEqual(["shared.tsx"]);
    expect(readFileSync(join(root, "shared.tsx")).toString()).toBe("agent edit");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("a path saved over in round one is named once when a later round re-sends it", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-resend-"));
    const rootFd = openSync(root, "r");
    const pushed = Buffer.from("pushed");
    const sibling = Buffer.from("sibling wrote this");
    writeFileSync(join(root, "shared.tsx"), sibling);
    const guard = new WorkspaceStaleBaseGuard(
      new Map([["shared.tsx", sha256Hex(pushed)]]),
      true,
      NO_WORKSPACE_IGNORE_RULES,
    );
    const overwritten = new Set<string>();
    const rounds = twoRounds("shared.tsx");

    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      priorByPath: new Map([["shared.tsx", { path: "shared.tsx", content: sibling, identity: { dev: 1, ino: 2 } }]]),
      baselineFiles: [{ path: "shared.tsx", size: pushed.byteLength, digest: sha256Hex(pushed) }],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile: lastSaveWinsWriter(root, guard, overwritten),
      nextPull: async () => rounds[1] as (typeof rounds)[number],
    });

    expect([...overwritten]).toEqual(["shared.tsx"]);
    expect(readFileSync(join(root, "shared.tsx")).toString()).toBe("agent-round-2");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("a later page holding only refused writes still lets the next page land", async () => {
    // Each page is the next contiguous slice of the immutable sandbox plan, so
    // a page whose every file was refused is progress, not a repeat. The one
    // refusal left is a lost exclusive create: another writer created the path
    // after the pull's host snapshot, so the pull never saw a prior copy.
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-refused-page-"));
    const rootFd = openSync(root, "r");
    const sibling = Buffer.from("sibling wrote this");
    writeFileSync(join(root, "shared.tsx"), sibling);
    const guard = new WorkspaceStaleBaseGuard(new Map(), true, NO_WORKSPACE_IGNORE_RULES);
    const overwritten = new Set<string>();
    const refused: string[] = [];
    const rounds = [
      {
        files: [{ path: "a.txt", content: Buffer.from("agent a") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      {
        files: [{ path: "shared.tsx", content: Buffer.from("agent edit") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      {
        files: [{ path: "b.txt", content: Buffer.from("agent b") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true as boolean },
      },
    ];
    let nextRound = 1;
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const write = lastSaveWinsWriter(root, guard, overwritten);

    const result = await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths: [],
      failedPaths,
      writeFile(rootFdArg, file, prior) {
        try {
          return write(rootFdArg, file, prior);
        } catch (error) {
          if (error instanceof WorkspaceStaleBaseOverwriteError) refused.push(file.path);
          throw error;
        }
      },
      nextPull: async () => (rounds[nextRound++] as (typeof rounds)[number] | undefined) ?? null,
    });

    expect(refused).toEqual(["shared.tsx"]);
    expect([...overwritten]).toEqual([]);
    expect(readFileSync(join(root, "shared.tsx"))).toEqual(sibling);
    expect(readFileSync(join(root, "b.txt")).toString()).toBe("agent b");
    expect(result).toMatchObject({ rounds: 3, laterRoundIncomplete: false });
    expect(result.pull.metadata.selectionComplete).toBe(true);
    expect(failedPaths).toEqual([]);
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("recreates a push-time file another chat deleted, and names it", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-stale-base-delete-"));
    const rootFd = openSync(root, "r");
    const pushed = Buffer.from("pushed");
    const guard = new WorkspaceStaleBaseGuard(
      new Map([["shared.tsx", sha256Hex(pushed)]]),
      true,
      NO_WORKSPACE_IGNORE_RULES,
    );
    const overwritten = new Set<string>();

    await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: {
        files: [{ path: "shared.tsx", content: Buffer.from("agent edit") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
      },
      priorByPath: new Map(),
      baselineFiles: [{ path: "shared.tsx", size: pushed.byteLength, digest: sha256Hex(pushed) }],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile: lastSaveWinsWriter(root, guard, overwritten),
      nextPull: async () => null,
    });

    expect([...overwritten]).toEqual(["shared.tsx"]);
    expect(readFileSync(join(root, "shared.tsx")).toString()).toBe("agent edit");
    closeSync(rootFd);
    await rm(root, { recursive: true, force: true });
  });

  test("re-applies a path an earlier round already wrote even when the first-round baseline was untrusted", async () => {
    // The delta baseline the host published for round 1 cannot name a file the
    // pull itself creates in round 1. When the sandbox re-sends that path in a
    // later round, the write must still be snapshot-bound against the bytes on
    // disk instead of an exclusive create that fails on the pull's own file.
    const root = await mkdtemp(join(tmpdir(), "bridge-convergence-resend-"));
    const rootFd = openSync(root, "r");
    const skipped: Record<string, number> = {};
    const changedPaths: string[] = [];
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const rounds = [
      {
        files: [{ path: "generated.txt", content: Buffer.from("first") }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      {
        files: [
          { path: "generated.txt", content: Buffer.from("second") },
          { path: "later.txt", content: Buffer.from("later") },
        ],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
      },
    ];

    const result = await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: rounds[0] as (typeof rounds)[number],
      priorByPath: new Map(),
      // The round-1 baseline the sandbox was given: empty, and frozen for the pull.
      baselineFiles: [],
      skipped,
      changedPaths,
      failedPaths,
      writeFile(_rootFd, file, prior) {
        // Exclusive create when no prior is supplied, exactly like the bridge's
        // snapshot-bound writer, so a stale membership set surfaces as EEXIST.
        writeFileSync(join(root, file.path), file.content, prior ? {} : { flag: "wx" });
      },
      nextPull: async () => rounds[1] as (typeof rounds)[number],
    });

    closeSync(rootFd);
    expect(result).toMatchObject({ rounds: 2, count: 3, laterRoundIncomplete: false });
    expect(failedPaths).toEqual([]);
    expect(skipped.transfer_failed).toBeUndefined();
    expect(changedPaths).toEqual(["generated.txt", "later.txt"]);
    expect(await readFile(join(root, "generated.txt"), "utf8")).toBe("second");
    expect(await readFile(join(root, "later.txt"), "utf8")).toBe("later");
  });

  test("stops a non-converging pull at the first round that lands no new path", async () => {
    // A sandbox that keeps re-sending the same selection can never converge, so
    // the loop must not spend the whole round budget re-asking for it.
    const root = await mkdtemp(join(tmpdir(), "bridge-convergence-stall-"));
    const rootFd = openSync(root, "r");
    const skipped: Record<string, number> = {};
    const changedPaths: string[] = [];
    const failedPaths: WorkspaceBridgeFailedPath[] = [];
    const stalled = {
      files: [{ path: "generated.txt", content: Buffer.from("same") }],
      metadata: { manifestComplete: true, oversized: 0, selectionComplete: false },
    };
    let nextPullCalls = 0;

    const result = await runWorkspacePullConvergence({
      workspaceRootFd: rootFd,
      initialPull: stalled,
      priorByPath: new Map(),
      baselineFiles: [],
      skipped,
      changedPaths,
      failedPaths,
      writeFile(_rootFd, file, prior) {
        writeFileSync(join(root, file.path), file.content, prior ? {} : { flag: "wx" });
      },
      nextPull: async () => {
        nextPullCalls++;
        return stalled;
      },
    });
    closeSync(rootFd);

    expect(nextPullCalls).toBe(1);
    expect(result.rounds).toBe(2);
    expect(result.rounds).toBeLessThan(MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS);
    expect(result.laterRoundIncomplete).toBe(false);
    expect(failedPaths).toEqual([]);
    expect(skipped.transfer_failed).toBeUndefined();
  });

  test("the bounded round budget covers the full structural manifest at the production file cap", async () => {
    const fullManifestRounds = Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / MAX_BRIDGE_FILES);
    const makeRound = (round: number) => ({
      files: Array.from({ length: MAX_BRIDGE_FILES }, (_, index) => ({
        path: `generated-${String(round * MAX_BRIDGE_FILES + index).padStart(6, "0")}.txt`,
        content: Buffer.alloc(0),
      })),
      metadata: {
        manifestComplete: true,
        oversized: 0,
        selectionComplete: round + 1 === fullManifestRounds,
      },
    });
    let nextRound = 1;
    const changedPaths: string[] = [];
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: makeRound(0),
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths,
      failedPaths: [],
      writeFile() {},
      nextPull: async () => makeRound(nextRound++),
    });

    expect(MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS).toBe(
      Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / Math.floor(MAX_BRIDGE_TOTAL_BYTES / MAX_BRIDGE_FILE_BYTES)) + 1,
    );
    expect(result).toMatchObject({
      rounds: fullManifestRounds,
      count: MAX_BRIDGE_SCANNED_ENTRIES,
      laterRoundIncomplete: false,
    });
    expect(changedPaths).toHaveLength(MAX_BRIDGE_SCANNED_ENTRIES);
  });

  test("one-new-path pages stop at the whole-pull RPC envelope with an honest incomplete result", async () => {
    let nextPullCalls = 0;
    const makeRound = (round: number) => ({
      files: [{ path: `generated-${String(round).padStart(3, "0")}.txt`, content: Buffer.alloc(0) }],
      metadata: { manifestComplete: true, oversized: 0, selectionComplete: false },
    });
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: makeRound(0),
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile() {},
      operationalPlan: { maxRounds: Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / MAX_BRIDGE_FILES) + 1, maxBytes: 0 },
      nextPull: async () => makeRound(++nextPullCalls),
    });

    expect(nextPullCalls).toBe(Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / MAX_BRIDGE_FILES));
    expect(result).toMatchObject({
      rounds: Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / MAX_BRIDGE_FILES) + 1,
      laterRoundIncomplete: true,
    });
  });

  test("does not request another page once the monotonic whole-pull deadline is exhausted", async () => {
    let nowCalls = 0;
    let nextPullCalls = 0;
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: {
        files: [{ path: "first.txt", content: Buffer.alloc(0) }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile() {},
      now: () => 10_000 + (nowCalls++ === 0 ? 0 : MAX_WORKSPACE_PULL_DEADLINE_MS),
      nextPull: async () => {
        nextPullCalls++;
        return {
          files: [{ path: "later.txt", content: Buffer.alloc(0) }],
          metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
        };
      },
    });
    expect(nextPullCalls).toBe(0);
    expect(result).toMatchObject({ rounds: 1, laterRoundIncomplete: true });
  });

  test("does not apply a page that returns after the whole-pull deadline", async () => {
    const nowValues = [10_000, 10_000, 10_000 + MAX_WORKSPACE_PULL_DEADLINE_MS];
    const changedPaths: string[] = [];
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: {
        files: [{ path: "first.txt", content: Buffer.alloc(0) }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths,
      failedPaths: [],
      writeFile() {},
      now: () => nowValues.shift() ?? 10_000 + MAX_WORKSPACE_PULL_DEADLINE_MS,
      nextPull: async () => ({
        files: [{ path: "late.txt", content: Buffer.alloc(1) }],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
      }),
    });

    expect(changedPaths).toEqual(["first.txt"]);
    expect(result).toMatchObject({ count: 1, rounds: 1, laterRoundIncomplete: true });
  });

  test("stops at the immutable plan's cumulative bytes before applying one byte over it", async () => {
    let nextPullCalls = 0;
    const plannedBytes = MAX_BRIDGE_TOTAL_BYTES * 8;
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: {
        files: [
          {
            path: "budget.bin",
            content: { byteLength: plannedBytes } as unknown as Buffer<ArrayBuffer>,
          },
        ],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile() {},
      operationalPlan: { maxRounds: 2, maxBytes: plannedBytes },
      nextPull: async () => {
        nextPullCalls++;
        return {
          files: [{ path: "over.bin", content: Buffer.alloc(1) }],
          metadata: { manifestComplete: true, oversized: 0, selectionComplete: true },
        };
      },
    });

    expect(nextPullCalls).toBe(1);
    expect(result).toMatchObject({ bytes: plannedBytes, rounds: 1, laterRoundIncomplete: true });
  });

  test("derives large-file RPC and cumulative-byte bounds from exact immutable plan packing", () => {
    const entries = Array.from({ length: 7 }, (_, index) => ({
      path: `large-${index}.bin`,
      size: MAX_BRIDGE_FILE_BYTES,
      digest: "a".repeat(64),
    }));
    expect(
      workspacePullOperationalPlan(
        {
          identity: "a".repeat(32),
          path: "/tmp/.somic-pull-plan.pages",
          offset: 0,
          index: 6,
          plannedEntries: entries,
          fileCountCap: 0,
          totalCap: 0,
        },
        { maxFiles: MAX_BRIDGE_FILES, maxBytes: MAX_BRIDGE_TOTAL_BYTES },
      ),
    ).toEqual({ maxRounds: 2, maxBytes: 7 * MAX_BRIDGE_FILE_BYTES });
  });

  test("an empty context-reserved first round can still converge on project files", async () => {
    let nextPullCalls = 0;
    const result = await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: {
        files: [],
        metadata: { manifestComplete: true, oversized: 0, selectionComplete: false as boolean },
      },
      priorByPath: new Map(),
      baselineFiles: [],
      skipped: {},
      changedPaths: [],
      failedPaths: [],
      writeFile() {},
      nextPull: async () => {
        nextPullCalls++;
        return {
          files: [{ path: ".env", content: Buffer.from("MODE=preview") }],
          metadata: { manifestComplete: true, oversized: 0, selectionComplete: true as boolean },
        };
      },
    });

    expect(nextPullCalls).toBe(1);
    expect(result).toMatchObject({ rounds: 2, count: 1, bytes: 12, laterRoundIncomplete: false });
  });
});

describe("workspace pull archive enumeration", () => {
  test("real byte-page selection resumes at the first file that did not fit", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-byte-page-selection-"));
    const planPath = join(root, "plan");
    const firstList = join(root, "first.list");
    const firstMetadata = join(root, "first.metadata");
    const secondList = join(root, "second.list");
    const secondMetadata = join(root, "second.metadata");
    await writeFile(
      planPath,
      Buffer.concat([
        manifestEntry("a.bin", Buffer.alloc(4)),
        manifestEntry("b.bin", Buffer.alloc(4)),
        manifestEntry("c.bin", Buffer.alloc(1)),
      ]),
    );

    const runPage = async (offset: number, index: number, list: string, metadata: string) => {
      const child = Bun.spawn(
        [
          "bun",
          "-e",
          WORKSPACE_PULL_PAGE_SCRIPT,
          planPath,
          String(offset),
          list,
          "3",
          "5",
          "3",
          String(index),
          metadata,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      return (await readFile(metadata)).toString().split("\0").slice(0, -1).map(Number);
    };

    try {
      const first = await runPage(0, 0, firstList, firstMetadata);
      expect((await readFile(firstList)).toString()).toBe("a.bin\0");
      expect(first.slice(0, 2)).toEqual([1, 4]);
      expect(first.slice(3)).toEqual([1, 0, 0, 2]);

      const second = await runPage(first[2] as number, first[3] as number, secondList, secondMetadata);
      expect((await readFile(secondList)).toString()).toBe("b.bin\0c.bin\0");
      expect(second.slice(0, 2)).toEqual([2, 5]);
      expect(second.slice(3)).toEqual([3, 1, 0, 0]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([1, 2])("fails the archive when grouped find invocation %d fails", async (failingCall) => {
    const root = await mkdtemp(join(tmpdir(), "bridge-find-failure-"));
    const scratchRoot = await mkdtemp(join(tmpdir(), "bridge-find-scratch-"));
    await mkdir(join(root, ".studio/refs"), { recursive: true });
    await mkdir(join(root, LEGACY_PROVIDER_STATE_ROOT), { recursive: true });
    const fakeBin = join(root, "bin");
    await mkdir(fakeBin);
    const fakeFind = join(fakeBin, "find");
    await writeFile(
      fakeFind,
      `#!/bin/sh
count_file="$PWD/.find-count"
count=0
if [ -f "$count_file" ]; then count=$(cat "$count_file"); fi
count=$((count + 1))
printf '%s' "$count" > "$count_file"
if [ "$count" -eq ${failingCall} ]; then exit 23; fi
exit 0
`,
    );
    await chmod(fakeFind, 0o755);
    const shell = Bun.spawn(
      [
        "bash",
        "-c",
        WORKSPACE_PULL_ARCHIVE_SCRIPT,
        "workspace-pull",
        join(scratchRoot, ".scan"),
        join(scratchRoot, ".list"),
        join(scratchRoot, ".archive"),
        join(scratchRoot, ".directories"),
        join(scratchRoot, ".manifest"),
        "task_project",
        String(MAX_BRIDGE_FILES),
        String(MAX_BRIDGE_TOTAL_BYTES),
        String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
        String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
      ],
      {
        cwd: root,
        env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    try {
      expect(await shell.exited).not.toBe(0);
      expect(await readFile(join(root, ".find-count"), "utf-8")).toBe(String(failingCall));
    } finally {
      await Promise.all([root, scratchRoot].map((path) => rm(path, { recursive: true, force: true })));
    }
  });
});

function makeDeletionBaseline(
  project: Record<string, string> = {},
  chatContext: Record<string, string> = {},
): WorkspaceBridgeDeletionBaseline {
  const root = (files: Record<string, string>) => ({
    selectionComplete: true,
    files: Object.entries(files).map(([path, content]) => ({
      path,
      size: Buffer.byteLength(content),
      digest: createHash("sha256").update(content).digest("hex"),
    })),
  });
  return { project: root(project), chatContext: root(chatContext), projectIgnore: NO_WORKSPACE_IGNORE_RULES };
}

async function makeCanonicalBridgeWorkspace(prefix: string): Promise<string> {
  const artifactsRoot = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
  await mkdir(workspace, { recursive: true });
  return workspace;
}

/**
 * In-memory fake sandbox. `mapPath` models how the backend resolves paths:
 * - Vercel-style (identity): files live at the absolute path the caller passes,
 *   `find .` runs cwd-relative.
 * - DigitalOcean-runner-style (`confined`): the runner re-roots ANY caller path
 *   (absolute or relative) under its own workspaceRoot and does NOT confine
 *   command ARGS — only `cwd` and file-op paths. Modeling this is the whole point
 *   (a fake that only maps cwd would pass while prod fails — see the pull fix).
 */
function makeMemSandbox(
  seed: Record<string, string> = {},
  mapPath: (p: string) => string = (p) => p,
  identity: { name?: string; runtimeSessionId?: string | null } = {},
): SandboxHandle & {
  fs: Map<string, Buffer>;
  fileSizes: Map<string, number>;
  omitArchivePaths: Set<string>;
  archiveSelections: Map<string, string[]>;
  failBaselineWrites: boolean;
  corruptBaselineWrites: boolean;
  hashingAvailable: boolean;
} {
  const fs = new Map<string, Buffer>();
  for (const [p, c] of Object.entries(seed)) fs.set(mapPath(p), Buffer.from(c));
  const handle: SandboxHandle & {
    fs: Map<string, Buffer>;
    fileSizes: Map<string, number>;
    omitArchivePaths: Set<string>;
    archiveSelections: Map<string, string[]>;
    failBaselineWrites: boolean;
    corruptBaselineWrites: boolean;
    hashingAvailable: boolean;
  } = {
    name: identity.name ?? "mem",
    workspaceRoot: "/vercel/sandbox",
    isPersistent: false,
    runtimeSessionId: identity.runtimeSessionId === undefined ? "mem-session" : identity.runtimeSessionId,
    fs,
    fileSizes: new Map(),
    omitArchivePaths: new Set(),
    archiveSelections: new Map(),
    failBaselineWrites: false,
    corruptBaselineWrites: false,
    hashingAvailable: true,
    async readFile(p) {
      return fs.get(mapPath(p)) ?? null;
    },
    async writeFile(p, c) {
      if (handle.failBaselineWrites && p.endsWith(".baseline")) throw new Error("baseline upload failed");
      fs.set(
        mapPath(p),
        handle.corruptBaselineWrites && p.endsWith(".baseline") ? Buffer.from("malformed") : Buffer.from(c),
      );
    },
    async removeFile(p) {
      fs.delete(mapPath(p));
    },
    async exists(p) {
      return fs.has(mapPath(p));
    },
    async mkdir() {},
    async runCommand(cmd, args, opts) {
      if (cmd === "bash") {
        const logicalRoot = opts?.cwd ?? ".";
        const searchRoot = mapPath(logicalRoot);
        const prefix = `${searchRoot.replace(/\/+$/, "")}/`;
        const rootKind = (args[8] || "project") as WorkspaceBridgeRootKind;
        const maxFiles = Number(args[9] || MAX_BRIDGE_FILES);
        const maxBytes = Number(args[10] || MAX_BRIDGE_TOTAL_BYTES);
        const baselinePath = args[13] ?? "";
        const baselineIdentity = args[14] ?? "";
        const paginationPath = args[15] ?? "";
        const paginationIdentity = args[16] ?? "";
        const paginationOffset = Number(args[17] ?? 0);
        const paginationIndex = Number(args[19] ?? 0);
        const paginationMode = args[20] ?? "none";
        const candidates = [...fs.entries()]
          .filter(([path]) => path.startsWith(prefix))
          .map(([path, content]) => ({
            path: path.slice(prefix.length),
            content,
            size: handle.fileSizes.get(path) ?? content.byteLength,
          }))
          .filter((candidate) => candidate.path !== baselinePath && candidate.path !== paginationPath)
          .filter((candidate) => isWorkspacePullPathAllowed(candidate.path, rootKind))
          .sort((left, right) => left.path.localeCompare(right.path));
        const archiveInput: Record<string, Buffer> = Object.create(null);
        const baselineEntries = new Map<string, { size: number; digest: string }>();
        let trustedBaseline = false;
        if (baselinePath && baselineIdentity && handle.hashingAvailable) {
          const raw = fs.get(mapPath(resolve(logicalRoot, baselinePath)));
          const fields = raw?.toString().split("\0") ?? [];
          if (fields.at(-1) === "") fields.pop();
          const count = Number(fields[3]);
          trustedBaseline =
            fields[0] === String(WORKSPACE_PULL_BASELINE_VERSION) &&
            fields[1] === baselineIdentity &&
            fields[2] === rootKind &&
            Number.isSafeInteger(count) &&
            count >= 0 &&
            fields.length === 4 + count * 3;
          if (trustedBaseline) {
            for (let index = 0; index < count; index++) {
              const path = fields[4 + index * 3] ?? "";
              const size = Number(fields[5 + index * 3]);
              const digest = fields[6 + index * 3] ?? "";
              if (!path || !Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(digest)) {
                trustedBaseline = false;
                break;
              }
              baselineEntries.set(path, { size, digest });
            }
            if (baselineEntries.size !== count) trustedBaseline = false;
          }
        }
        const changedCandidates = candidates.filter((candidate) => {
          const digest = sha256Hex(candidate.content);
          const prior = trustedBaseline ? baselineEntries.get(candidate.path) : undefined;
          return !(prior?.size === candidate.size && prior.digest === digest);
        });
        let plannedCandidates = changedCandidates.filter((candidate) => candidate.size <= MAX_BRIDGE_FILE_BYTES);
        if (paginationPath) {
          const storedPlan = fs.get(mapPath(resolve(logicalRoot, paginationPath)));
          if (paginationMode === "resume") {
            if (!storedPlan) return { exitCode: 1, stdout: "", stderr: "missing pagination plan" };
            const plannedPaths = JSON.parse(storedPlan.toString()) as string[];
            const byPath = new Map(candidates.map((candidate) => [candidate.path, candidate]));
            plannedCandidates = plannedPaths
              .map((path) => byPath.get(path))
              .filter((candidate) => candidate !== undefined);
          } else if (paginationMode === "create") {
            if (storedPlan) return { exitCode: 1, stdout: "", stderr: "pagination plan already exists" };
            fs.set(
              mapPath(resolve(logicalRoot, paginationPath)),
              Buffer.from(JSON.stringify(plannedCandidates.map((candidate) => candidate.path))),
            );
          } else return { exitCode: 1, stdout: "", stderr: "invalid pagination mode" };
        }
        let selectedCount = 0;
        let selectedBytes = 0;
        let oversized = paginationPath ? changedCandidates.length - plannedCandidates.length : 0;
        let fileCountCap = 0;
        let totalCap = 0;
        const selectionCandidates = paginationPath ? plannedCandidates.slice(paginationIndex) : candidates;
        for (const candidate of selectionCandidates) {
          if (handle.omitArchivePaths.has(`${rootKind}:${candidate.path}`)) continue;
          const digest = sha256Hex(candidate.content);
          const prior = trustedBaseline ? baselineEntries.get(candidate.path) : undefined;
          const unchanged = prior?.size === candidate.size && prior.digest === digest;
          if (unchanged) {
            // Manifest-only: a trusted size+digest match deliberately omits content.
          } else if (candidate.size > MAX_BRIDGE_FILE_BYTES) {
            oversized++;
          } else if (selectedCount >= maxFiles) {
            fileCountCap = selectionCandidates.length - selectedCount;
            break;
          } else if (selectedBytes + candidate.size > maxBytes) {
            totalCap = selectionCandidates.length - selectedCount;
            break;
          } else {
            archiveInput[candidate.path] = candidate.content;
            selectedCount++;
            selectedBytes += candidate.size;
          }
        }
        if (paginationPath && paginationIndex + selectedCount < plannedCandidates.length && !handle.hashingAvailable) {
          return { exitCode: 1, stdout: "", stderr: "pagination requires complete digests" };
        }
        handle.archiveSelections.set(rootKind, Object.keys(archiveInput));
        const archivePath = args[5];
        const manifestPath = args[7];
        if (!archivePath || !manifestPath) return { exitCode: 1, stdout: "", stderr: "missing pull path" };
        const archiveBytes = Buffer.from(await new Bun.Archive(archiveInput).bytes());
        const manifestBytes = Buffer.concat(
          candidates.map((candidate) =>
            Buffer.from(
              `${candidate.path}\0${candidate.size}\0${
                handle.hashingAvailable ? sha256Hex(candidate.content) : "0".repeat(64)
              }\0`,
            ),
          ),
        );
        fs.set(mapPath(resolve(logicalRoot, archivePath)), archiveBytes);
        fs.set(mapPath(resolve(logicalRoot, manifestPath)), manifestBytes);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 4,
            archivePath,
            archiveBytes: archiveBytes.byteLength,
            manifestPath,
            manifestBytes: manifestBytes.byteLength,
            manifestCount: candidates.length,
            manifestComplete: true,
            manifestEntryCap: 0,
            manifestBytesCap: 0,
            selectedCount,
            selectedBytes,
            directoryCount: 0,
            directoryCap: 0,
            selectionComplete:
              oversized + fileCountCap + totalCap === 0 &&
              (!paginationPath || paginationIndex + selectedCount === plannedCandidates.length),
            oversized,
            fileCountCap,
            totalCap,
            baselineIdentity: trustedBaseline ? baselineIdentity : null,
            hashAlgorithm: handle.hashingAvailable ? "sha256sum" : null,
            manifestDigestComplete: handle.hashingAvailable,
            paginationIdentity: paginationPath ? paginationIdentity : null,
            paginationOffset: paginationPath ? paginationOffset : 0,
            paginationNextOffset: paginationPath ? paginationIndex + selectedCount : 0,
            paginationCount: paginationPath ? plannedCandidates.length : 0,
            paginationIndex: paginationPath ? paginationIndex + selectedCount : 0,
          }),
          stderr: "",
        };
      }
      // The bridge only runs `find . -type f …` with a cwd (relative search).
      // Command ARGS are NOT re-rooted (mirrors the runner: only cwd is confined),
      // so an absolute find arg would find nothing — exactly the prod bug.
      if (cmd === "find") {
        const isRelativeSearch = args[0] === ".";
        const searchRoot = isRelativeSearch ? mapPath(opts?.cwd ?? ".") : (args[0] ?? "/");
        const prefix = `${searchRoot.replace(/\/+$/, "")}/`;
        const matches = [...fs.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => (isRelativeSearch ? `./${k.slice(prefix.length)}` : k))
          .sort();
        return { exitCode: 0, stdout: `${matches.join("\n")}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      throw new Error("not used");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
  return handle;
}

/** Mirrors runner-daemon `confined()`: any path (leading `/` treated as relative) re-roots under workspaceRoot. */
function confinedUnder(workspaceRoot: string): (p: string) => string {
  return (p) => resolve(workspaceRoot, p.startsWith("/") ? `.${p}` : p);
}

function makeLocalSandbox(env?: Record<string, string | undefined>): SandboxHandle {
  return {
    name: "local",
    workspaceRoot: "/",
    isPersistent: false,
    async readFile(path) {
      try {
        return await readFile(path);
      } catch {
        return null;
      }
    },
    async writeFile(path, content) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    async removeFile(path) {
      await unlink(path).catch(() => undefined);
    },
    async exists(path) {
      return access(path).then(
        () => true,
        () => false,
      );
    },
    async mkdir(path) {
      await mkdir(path, { recursive: true });
    },
    async runCommand(cmd, args, opts) {
      const child = Bun.spawn([cmd, ...args], {
        cwd: opts?.cwd,
        ...(env ? { env } : {}),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      throw new Error("not used");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
}

interface TestTarEntry {
  name: string;
  /** Raw header name bytes, written as is (GNU tar cuts a long name at byte 100). */
  nameBytes?: Buffer;
  content?: Buffer;
  prefix?: string;
  type?: string;
}

function writeTestTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  header.write(octal, offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function testTarHeader(entry: TestTarEntry): Buffer {
  const header = Buffer.alloc(512);
  const content = entry.content ?? Buffer.alloc(0);
  if (entry.nameBytes) entry.nameBytes.copy(header, 0, 0, 100);
  else header.write(entry.name, 0, 100, "utf-8");
  writeTestTarOctal(header, 100, 8, 0o644);
  writeTestTarOctal(header, 108, 8, 0);
  writeTestTarOctal(header, 116, 8, 0);
  writeTestTarOctal(header, 124, 12, content.byteLength);
  writeTestTarOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = (entry.type ?? "0").charCodeAt(0);
  header.write("ustar", 257, 5, "ascii");
  header[262] = 0;
  header.write("00", 263, 2, "ascii");
  if (entry.prefix) header.write(entry.prefix, 345, 155, "utf-8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const encoded = checksum.toString(8).padStart(6, "0");
  header.write(encoded, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function makeTestTar(entries: TestTarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    chunks.push(testTarHeader(entry), content);
    const padding = Math.ceil(content.byteLength / 512) * 512 - content.byteLength;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(String(length)) + Buffer.byteLength(body) !== length) {
    length = Buffer.byteLength(String(length)) + Buffer.byteLength(body);
  }
  return Buffer.from(`${length}${body}`);
}

describe("parseWorkspacePullTar", () => {
  test("pins the required-context incomplete error code", () => {
    expect(WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE).toBe("workspace_bridge_context_incomplete");
  });

  test("parses PAX Unicode paths, USTAR prefixes, empty files, and binary bytes", () => {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
    const unicode = Buffer.from("кирилиця");
    const gnuLongPath = `generated/${"long-segment-".repeat(10)}artifact.txt`;
    const archive = makeTestTar([
      { name: "PaxHeader/placeholder", content: paxRecord("path", "notes/нотатки.txt"), type: "x" },
      { name: "placeholder", content: unicode },
      { name: "empty.txt" },
      { name: "bin.dat", prefix: "assets/deep", content: binary },
      { name: "././@LongLink", content: Buffer.from(`${gnuLongPath}\0`), type: "L" },
      { name: "placeholder", content: Buffer.from("long") },
    ]);

    const files = parseWorkspacePullTar(archive);

    expect(files?.map((file) => file.path)).toEqual([
      "notes/нотатки.txt",
      "empty.txt",
      "assets/deep/bin.dat",
      gnuLongPath,
    ]);
    expect(files?.[0]?.content).toEqual(unicode);
    expect(files?.[1]?.content).toEqual(Buffer.alloc(0));
    expect(files?.[2]?.content).toEqual(binary);
    expect(files?.[3]?.content).toEqual(Buffer.from("long"));
  });

  test("reads a GNU long Cyrillic name whose 100-byte header cut splits a character", () => {
    const longName = `Звіт-${"дуже-довга-назва-".repeat(7)}.bin`;
    const encoded = Buffer.from(longName);
    // Byte 100 lands inside a two-byte Cyrillic character, as GNU tar 1.35 writes it.
    expect(encoded.byteLength).toBeGreaterThan(100);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(encoded.subarray(0, 100))).toThrow();
    const archive = makeTestTar([
      { name: "././@LongLink", content: Buffer.from(`${longName}\0`), type: "L" },
      { name: "", nameBytes: encoded.subarray(0, 100), content: Buffer.from("report") },
    ]);

    const files = parseWorkspacePullTar(archive);

    expect(files?.map((file) => file.path)).toEqual([longName]);
    expect(files?.[0]?.content).toEqual(Buffer.from("report"));
  });

  test("still rejects an undecodable header name when no long path replaces it", () => {
    const cut = Buffer.from(`Звіт-${"дуже-довга-назва-".repeat(7)}.bin`).subarray(0, 100);
    expect(parseWorkspacePullTar(makeTestTar([{ name: "", nameBytes: cut }]))).toBeNull();
  });

  test("rejects malformed checksums and missing end markers", () => {
    const archive = makeTestTar([{ name: "safe.txt", content: Buffer.from("safe") }]);
    const badChecksum = Buffer.from(archive);
    badChecksum[0] = "x".charCodeAt(0);
    const badPadding = Buffer.from(archive);
    badPadding[512 + Buffer.byteLength("safe")] = 1;

    expect(parseWorkspacePullTar(badChecksum)).toBeNull();
    expect(parseWorkspacePullTar(badPadding)).toBeNull();
    expect(parseWorkspacePullTar(archive.subarray(0, archive.byteLength - 512))).toBeNull();
  });

  test("rejects unsafe paths, non-regular types, and duplicate entries", () => {
    expect(parseWorkspacePullTar(makeTestTar([{ name: "../escape.txt" }]))).toBeNull();
    expect(parseWorkspacePullTar(makeTestTar([{ name: ".context/../escape.txt" }]))).toBeNull();
    expect(parseWorkspacePullTar(makeTestTar([{ name: ".context/chat/../../escape.txt" }]))).toBeNull();
    for (const type of ["1", "2", "3", "4", "5", "6"]) {
      expect(parseWorkspacePullTar(makeTestTar([{ name: "unsafe-type", type }]))).toBeNull();
    }
    expect(parseWorkspacePullTar(makeTestTar([{ name: "same.txt" }, { name: "same.txt" }]))).toBeNull();
  });

  test("accepts project dotfiles, including formerly reserved roots", () => {
    const contextArchive = makeTestTar([
      { name: ".context/chat-a/somic-artifacts.json", content: Buffer.from("{}") },
      { name: ".context/chat-a/.codex/session.jsonl", content: Buffer.from("state") },
    ]);

    expect(parseWorkspacePullTar(contextArchive, "project")?.map((file) => file.path)).toEqual([
      ".context/chat-a/somic-artifacts.json",
      ".context/chat-a/.codex/session.jsonl",
    ]);
    for (const path of [
      ".studio/private.json",
      ".somic-provider-state/codex/auth.json",
      ".env",
      "config/.npmrc",
      ".contextual/leak.txt",
      ".git/config",
      ".claude/skills/guide/SKILL.md",
    ]) {
      expect(
        parseWorkspacePullTar(makeTestTar([{ name: path, content: Buffer.from("project") }]), "project")?.map(
          (file) => file.path,
        ),
      ).toEqual([path]);
    }
    expect(
      parseWorkspacePullTar(
        makeTestTar([
          { name: "somic-artifacts.json", content: Buffer.from("{}") },
          { name: ".codex/session.jsonl", content: Buffer.from("state") },
        ]),
        "chat_context",
      )?.map((file) => file.path),
    ).toEqual(["somic-artifacts.json", ".codex/session.jsonl"]);
    expect(
      parseWorkspacePullTar(
        makeTestTar([{ name: ".somic/workspace-push-provenance.json", content: Buffer.from("forged") }]),
        "chat_context",
      ),
    ).toBeNull();
  });
});

describe("pushWorkspaceToSandbox", () => {
  // `directoryDeleteFailed` is the `.awesomic` directory itself: the sibling's new file
  // lives in it, so the empty-directory removal cannot succeed. Only the cached=false
  // restore reaches that attempt. No FILE delete fails in any of the three.
  test.each([
    { cached: true, pullBytes: 100, directoryDeleteFailed: 0 },
    { cached: true, pullBytes: 10, directoryDeleteFailed: 0 },
    { cached: false, pullBytes: 10, directoryDeleteFailed: 1 },
  ])("deletes unique hidden files beyond a pull page after cached=$cached restore (page=$pullBytes)", async ({
    cached,
    pullBytes,
    directoryDeleteFailed,
  }) => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-delete-restored-");
    const files = {
      "keep.txt": "0123456789",
      ".awesomic/unique.txt": "unique",
      ".awesomic/edited.txt": "before",
    };
    await mkdir(join(ws, ".awesomic"));
    for (const [path, content] of Object.entries(files)) await writeFile(join(ws, path), content);
    const digests = Object.fromEntries(Object.entries(files).map(([path, content]) => [path, sha256Hex(content)]));
    await mkdir(dirname(resolveProjectDriveRecordPath(ws)), { recursive: true });
    await writeFile(
      resolveProjectDriveRecordPath(ws),
      JSON.stringify({
        version: PROJECT_DRIVE_RECORD_VERSION,
        driveName: "proj-123e4567-e89b-12d3-a456-426614174000",
        files: digests,
      }),
    );
    const sb = makeMemSandbox();
    Object.defineProperties(sb, {
      freshSession: { value: true },
      projectDriveName: { value: "proj-123e4567-e89b-12d3-a456-426614174000" },
      projectDriveMode: { value: "snapshot" },
    });
    sb.writePrivateAuthFile = async () => {};
    const runCommand = sb.runCommand.bind(sb);
    sb.runCommand = async (command, args, opts) => {
      if (args[2] === PROJECT_DRIVE_OPS_SCRIPT && args[4] === "read") {
        return { exitCode: 3, stdout: "", stderr: "" };
      }
      if (args[2] === "project-drive-prefill") {
        if (cached)
          for (const [path, content] of Object.entries(files)) sb.fs.set(join(ws, path), Buffer.from(content));
        return {
          exitCode: 0,
          stdout: cached
            ? Object.entries(digests)
                .map(([path, digest]) => `${path}\0${digest}\0`)
                .join("")
            : "",
          stderr: "",
        };
      }
      return runCommand(command, args, opts);
    };
    try {
      const restored = await restorePersistentWorkspaceToSandbox(sb, ws, { drivePrefillEligible: true });
      expect(restored.completion).toBe("completed");
      expect(restored.skipped.drive_match ?? 0).toBe(cached ? 3 : 0);
      expect(restored.count).toBe(cached ? 0 : 3);
      expect(restored.deletionBaseline?.project.files.map((file) => file.path)).toEqual(Object.keys(files).sort());
      sb.fs.delete(join(ws, ".awesomic/unique.txt"));
      sb.fs.delete(join(ws, ".awesomic/edited.txt"));
      await writeFile(join(ws, ".awesomic/created.txt"), "another chat's new file");
      await writeFile(join(ws, ".awesomic/edited.txt"), "edited");
      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        pushDeletionBaseline: restored.deletionBaseline,
        pushFailedPaths: restored.failedPaths,
        limitsForTestOnly: { maxFiles: 10, maxBytes: pullBytes, maxDirectories: 10 },
      });
      // main's later-save-wins rule: a file a sibling chat edited after the push is
      // still deleted and named in `overwrittenDeletedPaths`, so the user is told and
      // the tombstone keeps it restorable. A file the sibling CREATED is untouched.
      expect([...pulled.deletedPaths].sort()).toEqual([".awesomic/edited.txt", ".awesomic/unique.txt"]);
      expect(pulled.overwrittenDeletedPaths).toEqual([".awesomic/edited.txt"]);
      await expect(readFile(join(ws, ".awesomic/unique.txt"))).rejects.toThrow();
      await expect(readFile(join(ws, ".awesomic/edited.txt"))).rejects.toThrow();
      expect(await readFile(join(ws, ".awesomic/created.txt"), "utf8")).toBe("another chat's new file");
      expect(pulled.skipped.delete_failed ?? 0).toBe(directoryDeleteFailed);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("real archive deletes a restored hidden file beyond the host content page and keeps a sibling's new file", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-delete-page-host-");
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-delete-page-sandbox-"));
    const local = makeLocalSandbox({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin` });
    await mkdir(join(ws, ".awesomic"));
    await writeFile(join(ws, "keep.txt"), "0123456789");
    await writeFile(join(ws, ".awesomic/unique.txt"), "unique");
    await writeFile(join(ws, ".awesomic/edited.txt"), "before");
    try {
      const restored = await restorePersistentWorkspaceToSandbox(local, ws, { sandboxProjectRoot: sandbox });
      expect(restored.completion).toBe("completed");
      await unlink(join(sandbox, ".awesomic/unique.txt"));
      await unlink(join(sandbox, ".awesomic/edited.txt"));
      await writeFile(join(ws, ".awesomic/created.txt"), "another chat's new file");
      await writeFile(join(ws, ".awesomic/edited.txt"), "edited");
      const pulled = await pullWorkspaceFromSandbox(local, ws, {
        sandboxProjectRoot: sandbox,
        pushDeletionBaseline: restored.deletionBaseline,
        pushFailedPaths: restored.failedPaths,
        limitsForTestOnly: { maxFiles: 10, maxBytes: 10, maxDirectories: 10 },
      });
      // main's later-save-wins rule: a file a sibling chat edited after the push is
      // still deleted and named in `overwrittenDeletedPaths`, so the user is told and
      // the tombstone keeps it restorable. A file the sibling CREATED is untouched.
      expect([...pulled.deletedPaths].sort()).toEqual([".awesomic/edited.txt", ".awesomic/unique.txt"]);
      expect(pulled.overwrittenDeletedPaths).toEqual([".awesomic/edited.txt"]);
      await expect(readFile(join(ws, ".awesomic/unique.txt"))).rejects.toThrow();
      await expect(readFile(join(ws, ".awesomic/edited.txt"))).rejects.toThrow();
      expect(await readFile(join(ws, ".awesomic/created.txt"), "utf8")).toBe("another chat's new file");
      expect(pulled.skipped.delete_failed ?? 0).toBe(0);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test.each([
    { cached: true, expectedWrites: 0, expectedSkips: 1 },
    { cached: false, expectedWrites: 1, expectedSkips: 0 },
  ])("fresh Drive prefill cached=$cached skips only a reported cache copy", async ({
    cached,
    expectedWrites,
    expectedSkips,
  }) => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-drive-prefill-");
    await writeFile(join(ws, "notes.md"), "hello");
    const digest = createHash("sha256").update("hello").digest("hex");
    await mkdir(dirname(resolveProjectDriveRecordPath(ws)), { recursive: true });
    await writeFile(
      resolveProjectDriveRecordPath(ws),
      JSON.stringify({
        version: PROJECT_DRIVE_RECORD_VERSION,
        driveName: "proj-123e4567-e89b-12d3-a456-426614174000",
        files: { "notes.md": digest },
      }),
    );
    const sb = makeMemSandbox();
    let writes = 0;
    sb.writeFile = async () => {
      writes++;
    };
    Object.defineProperties(sb, {
      freshSession: { value: true },
      projectDriveName: { value: "proj-123e4567-e89b-12d3-a456-426614174000" },
      projectDriveMode: { value: "read-write" },
    });
    sb.writePrivateAuthFile = async () => {};
    sb.runCommand = async (_command, args) => ({
      exitCode: 0,
      stdout: args[2] === "project-drive-prefill" && cached ? `notes.md\0${digest}\0` : "",
      stderr: "",
    });

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws, { drivePrefillEligible: true });
      expect(writes).toBe(expectedWrites);
      expect(result.skipped.drive_match ?? 0).toBe(expectedSkips);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("restores a workspace over one total bridge budget in bounded persistent stages", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-stages-");
    const stageFileBytes = 45 * 1024 * 1024;
    const files = Array.from({ length: 7 }, (_, index) => join(ws, `large-${index}.bin`));
    const received = new Map<string, number>();
    const sb = makeMemSandbox();
    sb.writeFile = async (path, content) => {
      received.set(path, content.byteLength);
    };
    // Sparse files keep fixture creation cheap; the bridge still has to read
    // and transfer more than the narrowed focused-test call ceiling.
    await Promise.all(
      files.map(async (path) => {
        await writeFile(path, "");
        await truncate(path, stageFileBytes);
      }),
    );

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws, { limitsForTestOnly: TEST_BRIDGE_LIMITS });

      expect(result.completion).toBe("completed");
      expect(result.bytes).toBeGreaterThan(TEST_BRIDGE_STAGE_BYTES);
      expect(result.skipped.total_cap).toBeGreaterThan(0);
      expect(received).toEqual(new Map(files.map((path) => [join(ws, basename(path)), stageFileBytes])));
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
    // 120s, not 15s: 7 × 45MB through the archive path — the same
    // runner-latency class measured at 47s/16s on a shared CI runner. The
    // budget covers slow I/O; a real hang still fails.
  }, 120_000);

  test("drops a path one stage's budget cut and no later walk sees from the deletion baseline", async () => {
    // The sibling of the staged push's own rule, proved on the restore path:
    // the baseline is what the sandbox holds. A path only ever digested — cut by
    // a stage's budget, then gone from the host — reads to the pull as a file the
    // agent deleted, so the pull deletes the host's copy of a file it never gave
    // the agent.
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-vanished-");
    for (let index = 0; index < 10; index++) {
      await writeFile(join(ws, `f-${String(index).padStart(2, "0")}.txt`), `body ${index}`);
    }
    const sb = makeMemSandbox();
    const write = sb.writeFile.bind(sb);
    let fileWrites = 0;
    sb.writeFile = async (path, content) => {
      await write(path, content);
      if (!path.endsWith(".txt")) return;
      fileWrites++;
      // Stage 1 fits eight of the ten. While it writes them another chat removes
      // one of the two the file-count cap cut, so no later walk sees it.
      if (fileWrites === 8) await unlink(join(ws, "f-09.txt"));
    };

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws, {
        limitsForTestOnly: { maxFiles: 8, maxBytes: TEST_BRIDGE_STAGE_BYTES },
      });

      expect(result.completion).toBe("completed");
      expect(result.skipped.file_count_cap).toBeGreaterThan(0);
      const baselinePaths = (result.deletionBaseline?.project.files ?? []).map((file) => file.path);
      expect(baselinePaths).not.toContain("f-09.txt");
      // The other path the cap cut did reach the sandbox on a later stage, so it stays.
      expect(baselinePaths).toContain("f-08.txt");
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  }, 60_000);

  test("does not mark a persistent restore complete when a terminal source limit is hit", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-terminal-");
    const oversized = join(ws, "oversized.bin");
    await writeFile(oversized, "");
    await truncate(oversized, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws);

      expect(result.completion).toBe("incomplete");
      expect(result.skipped.oversized).toBe(1);
      // This used to assert `failedPaths` stayed empty, on the theory that
      // oversized rejections travel in the bounded `oversizedFiles` sample
      // instead. That sample is diagnostic and capped, so past the cap a file
      // the restore never wrote left no durable record at all: the receipt
      // could not name it, and the next pull would read its absence as a
      // deletion the user asked for. The path is now recorded with the same
      // reason its histogram entry counts, which is what the receipt joins on.
      expect(result.failedPaths).toEqual([{ root: "project", path: "oversized.bin", reason: "oversized" }]);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });
  test("names an oversized dot-allowlist file the persistent restore could not write", async () => {
    // The directory-collector half of the loss: `.well-known` is admitted as an
    // ordinary tree, and an oversized file under it was read, counted, and —
    // before this — dropped. The single-file dot-allowlist loop is a separate
    // path with its own regression below.
    // The restore then reported a completion its own bytes did not back, and no
    // channel could say which file was missing.
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-dot-oversized-");
    await mkdir(join(ws, ".well-known"), { recursive: true });
    const oversized = join(ws, ".well-known", "big.json");
    await writeFile(oversized, "");
    await truncate(oversized, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws);

      expect(result.completion).toBe("incomplete");
      expect(result.skipped.oversized).toBe(1);
      expect(result.failedPaths).toContainEqual({
        root: "project",
        path: ".well-known/big.json",
        reason: "oversized",
      });
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("names an oversized workspace-apps gate file the persistent restore could not write", async () => {
    // The dot-allowlist loop is not the directory collector: it reads
    // `.somic/workspace-apps.json` as a single file. It recorded only
    // `read_failed` there, so an oversized gate file left `failedPaths` empty
    // while `incompleteRoot` said "project" — and `completion` is derived from
    // `failedPaths`, not from `incompleteRoot`. A restore that dropped the
    // revocation-bearing file therefore reported itself completed, and
    // `completeRequiredWorkspaceRestore` had nothing to fail on.
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-apps-oversized-");
    const gate = join(ws, WORKSPACE_APPS_FILE);
    await mkdir(dirname(gate), { recursive: true });
    await writeFile(gate, "");
    await truncate(gate, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws);

      expect(result.completion).toBe("incomplete");
      expect(result.skipped.oversized).toBe(1);
      expect(result.failedPaths).toContainEqual({
        root: "project",
        path: WORKSPACE_APPS_FILE,
        reason: "oversized",
      });
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("creates the promised workspace directories in one batched call on a persistent restore", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-batched-");
    await writeFile(join(ws, "brief.md"), "check folders");
    const sb = makeMemSandbox();
    // The restore fan-out is the second caller of the promised-directory
    // contract, so it needs its own guard: a missed conversion here is exactly
    // as invisible as one on the push path, and this path aborts on the first
    // failure rather than draining.
    const singleCalls: string[] = [];
    const batchedCalls: string[][] = [];
    sb.mkdir = async (path) => {
      singleCalls.push(path);
    };
    sb.mkdirMany = async (paths) => {
      batchedCalls.push([...paths]);
    };

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(batchedCalls).toEqual([
        [
          "images",
          "videos",
          "references",
          ".studio/refs/project-files",
          ".studio/refs/generated-artifacts",
          ".studio/refs/references",
          "imports",
        ].map((directory) => join(ws, directory)),
      ]);
      expect(singleCalls).toEqual([]);
      expect(result.failedPaths).toEqual([]);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("keeps a persistent restore terminal when a batched promised directory fails", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-batch-fail-");
    await writeFile(join(ws, "brief.md"), "check folders");
    const sb = makeMemSandbox();
    // Restore treats a missing promised directory as terminal. The batching
    // helper replays a failed batch per path to keep attribution, so the
    // per-path lane must still reject and the result must stay incomplete.
    sb.mkdirMany = async () => {
      throw new Error("batch mkdir failed");
    };
    sb.mkdir = async () => {
      throw new Error("mkdir failed");
    };

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("incomplete");
      expect(result.skipped.directory_create_failed).toBeGreaterThan(0);
      expect(result.failedPaths.length).toBeGreaterThan(0);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("names the real oversized files that blocked a persistent restore, bounded and with stat sizes", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-oversized-sample-");
    // Sparse files: the per-file cap is decided from the leaf's own stat before
    // any read, so an oversized fixture costs no disk bytes. Distinct sizes pin
    // that each sample carries ITS file's stat size, not a shared constant.
    //
    // The nested fixtures are load-bearing. The collector keys a sample as
    // `frame.path ? `${frame.path}/${name}` : name`, so at the workspace root the
    // bare filename and the relative path are the SAME string — a producer that
    // recorded `name` instead of `path` would pass a root-only fixture unnoticed.
    // Child directories are walked after the root's own files, so these sort last
    // and the bounded sample truncates inside them.
    const fixtures = [
      ...Array.from({ length: 7 }, (_unused, index) => `oversized-${index}.bin`),
      ...Array.from({ length: 3 }, (_unused, index) => `assets/raw/oversized-${index + 7}.bin`),
    ].map((path, index) => ({ path, size: MAX_BRIDGE_FILE_BYTES + 1 + index }));
    // MAX_BRIDGE_OVERSIZED_SAMPLES: the sample is a diagnosis aid, never an inventory.
    const maxSamples = 8;
    await Promise.all(
      fixtures.map(async ({ path, size }) => {
        const absolute = join(ws, path);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, "");
        await truncate(absolute, size);
      }),
    );

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws);

      expect(result.completion).toBe("incomplete");
      expect(result.skipped.oversized).toBe(fixtures.length);
      // The 8th sample carries a slash, so `path` is asserted as a real relative
      // path rather than a filename that only looks like one at the root.
      expect(result.oversizedFiles).toEqual(
        fixtures.slice(0, maxSamples).map(({ path, size }) => ({ root: "project", path, size })),
      );
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  // The chat context used to report failure by THROWING
  // WorkspaceBridgeContextIncompleteError, which carries no skipped counters and
  // no oversized sample. agent-worker.ts turns that throw into `null` on the
  // restore path, so `completeRequiredWorkspaceRestore` diagnosed the failure as
  // "missing" — non-deterministic — and a cap that is a STABLE property of the
  // tree kept the three-delivery retry loop the project root had just lost.
  // The result must be diagnosable for BOTH roots or the fail-fast is half a fix.
  test("reports a chat-context cap as a diagnosable restore result, not a bare context error", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-context-cap-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    // Sparse: the per-file cap is decided from the leaf's own stat, before any
    // read. Nested so the recorded sample is a real relative path, not a bare
    // name that only looks like one at the root.
    const oversized = join(chatContextRoot, "sessions", "rollout.jsonl");
    await mkdir(dirname(oversized), { recursive: true });
    await writeFile(oversized, "");
    await truncate(oversized, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws, { chatContextRoot });

      expect(result.completion).toBe("incomplete");
      // Which tree gave up. `skipped` is one histogram shared by both roots, so
      // without this a caller cannot tell a designer's own oversized file from
      // Studio's own chat state — and would blame the designer for both.
      expect(result.incompleteRoot).toBe("chat_context");
      expect(result.skipped.oversized).toBe(1);
      expect(result.oversizedFiles).toEqual([
        { root: "chat_context", path: "sessions/rollout.jsonl", size: MAX_BRIDGE_FILE_BYTES + 1 },
      ]);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("attributes a project-root restore failure to the project root", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-project-root-attr-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "provider state");
    const oversized = join(ws, "concept.fig");
    await writeFile(oversized, "");
    await truncate(oversized, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws, { chatContextRoot });

      expect(result.completion).toBe("incomplete");
      expect(result.incompleteRoot).toBe("project");
      expect(result.oversizedFiles).toEqual([
        { root: "project", path: "concept.fig", size: MAX_BRIDGE_FILE_BYTES + 1 },
      ]);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("leaves a completed restore with no incomplete root", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-complete-attr-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "provider state");
    await writeFile(join(ws, "brief.md"), "brief");

    try {
      const result = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws, { chatContextRoot });

      expect(result.completion).toBe("completed");
      expect(result.incompleteRoot).toBeUndefined();
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("allows a stable workspace to use more than four capped transfer stages", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-stage-boundary-");
    const stageFileBytes = 45 * 1024 * 1024;
    const files = Array.from({ length: 25 }, (_, index) => join(ws, `large-${index}.bin`));
    const received = new Set<string>();
    const sb = makeMemSandbox();
    sb.writeFile = async (path) => {
      received.add(path);
    };
    await Promise.all(
      files.map(async (path) => {
        await writeFile(path, "");
        await truncate(path, stageFileBytes);
      }),
    );

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("completed");
      expect(received.size).toBe(25);
      expect(result.skipped.persistent_restore_reconciliation_cap).toBeUndefined();
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
    // 120s, not 30s: the fixture reads 25 × 45MB through the archive path, and
    // a shared CI runner measured 47s where a dev machine takes
    // milliseconds. The budget covers slow I/O; a real
    // hang still fails.
  }, 120_000);

  test("keeps internal-root paths distinct from same-named project paths during persistent restore", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-prefix-");
    await mkdir(join(ws, ".studio/refs/nested"), { recursive: true });
    await mkdir(join(ws, "nested"), { recursive: true });
    await writeFile(join(ws, ".studio/refs/foo"), "internal");
    await writeFile(join(ws, "foo"), "project");
    const sb = makeMemSandbox();

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("completed");
      expect(sb.fs.get(join(ws, ".studio/refs/foo"))?.toString()).toBe("internal");
      expect(sb.fs.get(join(ws, "foo"))?.toString()).toBe("project");
      expect(result.deletionBaseline?.project.directories?.map((directory) => directory.path)).toEqual([
        ".studio",
        ".studio/refs",
        ".studio/refs/nested",
        "nested",
      ]);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("keeps external context refs separate from project-owned refs", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-refs-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await mkdir(join(ws, ".studio/refs"), { recursive: true });
    await mkdir(join(chatContextRoot, ".studio/refs"), { recursive: true });
    await writeFile(join(ws, ".studio/refs/user.md"), "project-owned");
    await writeFile(join(chatContextRoot, ".studio/refs/internal.md"), "studio-owned");
    const sb = makeMemSandbox();

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws, { chatContextRoot });

      expect(result.completion).toBe("completed");
      expect(sb.fs.get(join(ws, ".studio/refs/user.md"))?.toString()).toBe("project-owned");
      expect(sb.fs.get(join(chatContextRoot, ".studio/refs/internal.md"))?.toString()).toBe("studio-owned");
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("reconciles a source file changed during an earlier persistent restore stage", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-persistent-reconcile-");
    const source = join(ws, "changing.txt");
    const received: string[] = [];
    await writeFile(source, "first bytes");
    const sb = makeMemSandbox();
    sb.writeFile = async (_path, content) => {
      received.push(content.toString());
      if (received.length === 1) await writeFile(source, "final bytes");
    };

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("completed");
      expect(received).toEqual(["first bytes", "final bytes"]);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("materializes every promised workspace directory inside the sandbox", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-promised-directories-");
    await writeFile(join(ws, "brief.md"), "check folders");
    const sb = makeMemSandbox();
    const created: string[] = [];
    sb.mkdir = async (path) => {
      created.push(path);
    };

    await pushWorkspaceToSandbox(sb, ws);

    expect(created).toEqual(
      [
        "images",
        "videos",
        "references",
        ".studio/refs/project-files",
        ".studio/refs/generated-artifacts",
        ".studio/refs/references",
        "imports",
      ].map((directory) => join(ws, directory)),
    );
  });
  test("creates the promised workspace directories in one batched sandbox call", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-promised-batched-");
    await writeFile(join(ws, "brief.md"), "check folders");
    const sb = makeMemSandbox();
    // A batching backend is what production uses, so the promised-directory
    // contract must be reasserted through it rather than one mkdir per
    // directory: each sandbox call is a remote round trip with a fixed cost, and
    // this runs on the cold path of every new chat before the first token.
    const singleCalls: string[] = [];
    const batchedCalls: string[][] = [];
    sb.mkdir = async (path) => {
      singleCalls.push(path);
    };
    sb.mkdirMany = async (paths) => {
      batchedCalls.push([...paths]);
    };

    await pushWorkspaceToSandbox(sb, ws);

    expect(batchedCalls).toEqual([
      [
        "images",
        "videos",
        "references",
        ".studio/refs/project-files",
        ".studio/refs/generated-artifacts",
        ".studio/refs/references",
        "imports",
      ].map((directory) => join(ws, directory)),
    ]);
    expect(singleCalls).toEqual([]);
  });

  test("round-trips empty project directories and reports a bare rmdir", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-empty-folders-host-");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-empty-folders-sandbox-"));
    await mkdir(join(ws, "images/ads/gojiberry-ai"), { recursive: true });
    const sb = makeLocalSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandboxRoot });
      expect((await lstat(join(sandboxRoot, "images/ads/gojiberry-ai"))).isDirectory()).toBe(true);

      await rm(join(sandboxRoot, "images"), { recursive: true });
      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        sandboxProjectRoot: sandboxRoot,
        allowHostDeletions: true,
        pushDeletionBaseline: pushed.deletionBaseline,
      });

      expect(pulled.deletedDirectoryPaths).toEqual(["images/ads/gojiberry-ai", "images/ads", "images"]);
      expect(await Bun.file(join(ws, "images")).exists()).toBe(false);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("creates agent-authored empty directory chains on the host and reports them", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-empty-folders-created-");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-empty-folders-created-sandbox-"));
    const sb = makeLocalSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandboxRoot });
      // The agent's only filesystem action this turn: `mkdir -p` of an empty chain.
      await mkdir(join(sandboxRoot, "cleanup-proof/archive/obsolete"), { recursive: true });

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        sandboxProjectRoot: sandboxRoot,
        allowHostDeletions: true,
        pushDeletionBaseline: pushed.deletionBaseline,
      });

      expect(pulled.changedDirectoryPaths).toEqual([
        ".studio",
        "cleanup-proof",
        ".studio/refs",
        "cleanup-proof/archive",
        "cleanup-proof/archive/obsolete",
      ]);
      expect((await lstat(join(ws, "cleanup-proof/archive/obsolete"))).isDirectory()).toBe(true);
      // Promised directories the push seeds into every sandbox are contract
      // furniture, not agent-created folders: never mirrored or claimed.
      await expect(lstat(join(ws, "images"))).rejects.toThrow();
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("maps bridge bytes to explicit policy-derived sandbox project and context roots", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-policy-roots-");
    const chatContextRoot = await publishTestChatContext(ws, "policy-roots");
    await writeFile(join(ws, "index.html"), "project-bytes");
    await writeFile(join(chatContextRoot, "brief.md"), "context-bytes");
    const sb = makeMemSandbox();
    const sandboxProjectRoot = "/vercel/sandbox/artifacts/projects/10000000-0000-4000-8000-000000000001";
    const sandboxChatContextRoot =
      "/vercel/sandbox/artifacts/.somic-chat-contexts/10000000-0000-4000-8000-000000000001/policy-roots";

    await pushWorkspaceToSandbox(sb, ws, {
      chatContextRoot,
      sandboxProjectRoot,
      sandboxChatContextRoot,
    });

    expect(sb.fs.get(join(sandboxProjectRoot, "index.html"))?.toString()).toBe("project-bytes");
    expect(sb.fs.get(join(sandboxChatContextRoot, "brief.md"))?.toString()).toBe("context-bytes");
    sb.fs.set(join(sandboxProjectRoot, "index.html"), Buffer.from("project-updated"));
    sb.fs.set(join(sandboxChatContextRoot, "brief.md"), Buffer.from("context-updated"));

    await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      sandboxProjectRoot,
      sandboxChatContextRoot,
      allowHostDeletions: false,
    });

    expect(await readFile(join(ws, "index.html"), "utf8")).toBe("project-updated");
    expect(await readFile(join(chatContextRoot, "brief.md"), "utf8")).toBe("context-updated");
  });

  test("on a project VM the pull brings back only the chat context; the project stays on the Drive", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-project-vm-");
    const chatContextRoot = await publishTestChatContext(ws, "drive-chat");
    await writeFile(join(ws, "index.html"), "host-cache");
    await writeFile(join(chatContextRoot, "brief.md"), "context-bytes");
    const projectId = "10000000-0000-4000-8000-000000000002";
    const sb = makeMemSandbox({}, (p) => p, { name: `pvm-${projectId}`, runtimeSessionId: "session-1" });
    const sandboxProjectRoot = `/vercel/sandbox/artifacts/projects/${projectId}`;
    const sandboxChatContextRoot = `/vercel/sandbox/artifacts/.somic-chat-contexts/${projectId}/drive-chat`;
    const roots = { chatContextRoot, sandboxProjectRoot, sandboxChatContextRoot };
    const pushed = await pushWorkspaceToSandbox(sb, ws, roots);
    // Project changes that used to fail the whole pull: a long Cyrillic name and a churned file.
    sb.fs.set(join(sandboxProjectRoot, "index.html"), Buffer.from("drive-bytes"));
    sb.fs.set(join(sandboxProjectRoot, `Звіт-${"дуже-довга-назва-".repeat(7)}.bin`), Buffer.from("x"));
    sb.fs.set(join(sandboxChatContextRoot, "brief.md"), Buffer.from("context-updated"));

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      ...roots,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(pulled.completion).toBe("completed");
    expect(pulled.changedPaths).toEqual([]);
    expect(await readFile(join(chatContextRoot, "brief.md"), "utf8")).toBe("context-updated");
    expect(await readFile(join(ws, "index.html"), "utf8")).toBe("host-cache");
  });

  test("gives active chat context and project independent full transfer budgets", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-priority-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "context");
    for (let index = 0; index < TEST_BRIDGE_MAX_FILES; index++) {
      await writeFile(join(ws, `project-${String(index).padStart(4, "0")}.txt`), "p");
    }
    const sb = makeMemSandbox();

    const result = await pushWorkspaceToSandbox(sb, ws, {
      chatContextRoot,
      limitsForTestOnly: TEST_BRIDGE_LIMITS,
    });

    expect(sb.fs.get(join(chatContextRoot, "session.jsonl"))?.toString()).toBe("context");
    expect(result.skipped.file_count_cap).toBeUndefined();
    expect(sb.fs.get(join(ws, `project-${String(TEST_BRIDGE_MAX_FILES - 1).padStart(4, "0")}.txt`))?.toString()).toBe(
      "p",
    );
    expect(result.failedPaths).toEqual([]);
  });

  test("pushes durable OpenCode state through multiple immutable host pages without cap residue", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-opencode-state-push-pages-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = Array.from(
      { length: TEST_BRIDGE_MAX_FILES * 2 + 1 },
      (_, index) => `.opencode/xdg/state/entry-${String(index).padStart(4, "0")}.bin`,
    );
    for (const path of paths) {
      await mkdir(dirname(join(chatContextRoot, path)), { recursive: true });
      await writeFile(join(chatContextRoot, path), path);
    }
    const sb = makeMemSandbox();

    const result = await pushWorkspaceToSandbox(sb, ws, {
      chatContextRoot,
      limitsForTestOnly: TEST_BRIDGE_LIMITS,
    });

    expect(paths.every((path) => sb.fs.get(join(chatContextRoot, path))?.toString() === path)).toBe(true);
    expect(result.count).toBe(paths.length);
    expect(result.skipped.file_count_cap).toBeUndefined();
    expect(result.skipped.total_cap).toBeUndefined();
    expect(result.deletionBaseline?.chatContext.files).toHaveLength(paths.length);
  });

  test("fails push before provider use when a later immutable context entry changes", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-push-mutation-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = Array.from(
      { length: TEST_BRIDGE_MAX_FILES + 1 },
      (_, index) => `.opencode/xdg/state/entry-${String(index).padStart(4, "0")}.bin`,
    );
    for (const path of paths) {
      await mkdir(dirname(join(chatContextRoot, path)), { recursive: true });
      await writeFile(join(chatContextRoot, path), "before");
    }
    const sb = makeMemSandbox();
    const writeFileReal = sb.writeFile.bind(sb);
    let mutated = false;
    sb.writeFile = async (path, content) => {
      await writeFileReal(path, content);
      if (!mutated && path.startsWith(chatContextRoot) && !path.endsWith(".baseline")) {
        mutated = true;
        await writeFile(join(chatContextRoot, paths[TEST_BRIDGE_MAX_FILES] as string), "after!");
      }
    };

    await expect(
      pushWorkspaceToSandbox(sb, ws, { chatContextRoot, limitsForTestOnly: TEST_BRIDGE_LIMITS }),
    ).rejects.toThrow("active chat context push is incomplete");
  });

  test("provider scratch in the sandbox context root never consumes the per-turn file budget", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-scratch-budget-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-context-scratch-budget-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = makeLocalSandbox();

    try {
      await mkdir(sandboxProjectRoot, { recursive: true });
      // Codex clones its plugin marketplace below `.codex/.tmp` on every turn.
      // Production selected 5000/5000 files on this path with only 21% of the
      // byte budget used, and the context pull threw away a finished turn.
      const scratchRoot = join(sandboxChatContextRoot, ".codex/.tmp/plugins");
      await mkdir(scratchRoot, { recursive: true });
      for (let index = 0; index <= TEST_BRIDGE_MAX_FILES; index++) {
        await writeFile(join(scratchRoot, `plugin-${String(index).padStart(5, "0")}.json`), "{}");
      }
      await mkdir(join(sandboxChatContextRoot, ".codex/sessions"), { recursive: true });
      await writeFile(join(sandboxChatContextRoot, ".codex/sessions/rollout.jsonl"), "durable provider state");

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot,
        sandboxChatContextRoot,
        allowHostDeletions: false,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });

      expect(await readFile(join(chatContextRoot, ".codex/sessions/rollout.jsonl"), "utf8")).toBe(
        "durable provider state",
      );
      await expect(access(join(chatContextRoot, ".codex/.tmp"))).rejects.toThrow();
      expect(pulled.skipped.file_count_cap ?? 0).toBe(0);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("the sandbox context find and the host pull predicate select the same set", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-symmetry-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-context-symmetry-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = makeLocalSandbox();
    // Durable state, scratch, a prefix lookalike, and context dependencies:
    // these selectors stay separate from the project-root ignore policy.
    const fixture = [
      ".codex/config.toml",
      ".codex/sessions/rollout.jsonl",
      ".codex/.tmp/plugins.sha",
      ".codex/.tmp/plugins/.git/objects/ab/cdef",
      ".codex/.tmpx/keep.json",
      ".claude/skills/brand/SKILL.md",
      ".opencode/xdg/state/opencode.lock",
      "node_modules/pkg/index.js",
      "brief.md",
    ];

    try {
      await mkdir(sandboxProjectRoot, { recursive: true });
      for (const rel of fixture) {
        await mkdir(dirname(join(sandboxChatContextRoot, rel)), { recursive: true });
        await writeFile(join(sandboxChatContextRoot, rel), rel);
      }

      await pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot,
        sandboxChatContextRoot,
        allowHostDeletions: false,
      });

      const arrived: string[] = [];
      for (const rel of fixture) {
        const present = await access(join(chatContextRoot, rel)).then(
          () => true,
          () => false,
        );
        if (present) arrived.push(rel);
      }
      // A find that returned a path the predicate rejects fails the archive
      // outright; a predicate that allows what the find prunes shows up as a
      // missing file. Both directions are pinned by this equality.
      expect(arrived.sort()).toEqual(fixture.filter((rel) => isWorkspacePullPathAllowed(rel, "chat_context")).sort());
      expect(arrived).toContain(".codex/sessions/rollout.jsonl");
      expect(arrived).toContain(".codex/.tmpx/keep.json");
      expect(arrived).not.toContain(".codex/.tmp/plugins.sha");
      expect(arrived).not.toContain("node_modules/pkg/index.js");
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  // A CLI can write its own login store beside the chat's transcripts, with
  // derived tokens the transcript scrub cannot recognise. The chat's next turn
  // may belong to another editor, so neither direction may carry one, and the
  // next sync removes what an earlier turn left on either side.
  const PROVIDER_LOGIN_STORES = [
    ".claude/.credentials.json",
    ".codex/auth.json",
    ".cursor/runtime-7f/auth.json",
    ".opencode/xdg/data/opencode/auth.json",
  ];

  test("the context push carries no provider login store and removes the ones left on both sides", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-login-store-push-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-context-login-store-push-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = makeLocalSandbox();

    try {
      for (const rel of [...PROVIDER_LOGIN_STORES, ".claude/projects/-w/session.jsonl"]) {
        await mkdir(dirname(join(chatContextRoot, rel)), { recursive: true });
        await writeFile(join(chatContextRoot, rel), `host ${rel}`);
      }
      // What the previous turn's CLI left in the persistent sandbox.
      for (const rel of PROVIDER_LOGIN_STORES) {
        await mkdir(dirname(join(sandboxChatContextRoot, rel)), { recursive: true });
        await writeFile(join(sandboxChatContextRoot, rel), `sandbox ${rel}`);
      }

      const pushed = await pushWorkspaceToSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot,
        sandboxChatContextRoot,
      });

      expect(await readFile(join(sandboxChatContextRoot, ".claude/projects/-w/session.jsonl"), "utf8")).toBe(
        "host .claude/projects/-w/session.jsonl",
      );
      for (const rel of PROVIDER_LOGIN_STORES) {
        expect({ rel, sandbox: existsSync(join(sandboxChatContextRoot, rel)) }).toEqual({ rel, sandbox: false });
        expect({ rel, host: existsSync(join(chatContextRoot, rel)) }).toEqual({ rel, host: false });
      }
      expect(pushed.deletionBaseline?.chatContext.files.map((file) => file.path)).toEqual([
        ".claude/projects/-w/session.jsonl",
      ]);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("a context push whose sandbox login-store cleanup fails is a context push failure", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-login-store-fail-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sb = makeMemSandbox();
    sb.runCommand = async () => ({ exitCode: 1, stdout: "", stderr: "" });

    try {
      const pushed = pushWorkspaceToSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot: "/vercel/sandbox/project",
        sandboxChatContextRoot: "/vercel/sandbox/context",
      });
      // Admission rethrows only this class; any other push rejection is
      // swallowed and the provider would still run.
      await expect(pushed).rejects.toBeInstanceOf(WorkspaceBridgeContextIncompleteError);
      await expect(pushed).rejects.toMatchObject({
        diagnosis: { direction: "push", phase: "sandbox_context_write", reason: "sandbox_write_failed" },
      });
      expect(sb.fs.size).toBe(0);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("a restore removes the login stores on both sides before the context lands", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-login-store-restore-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-context-login-store-restore-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = makeLocalSandbox();

    try {
      for (const rel of [...PROVIDER_LOGIN_STORES, ".claude/projects/-w/session.jsonl"]) {
        await mkdir(dirname(join(chatContextRoot, rel)), { recursive: true });
        await writeFile(join(chatContextRoot, rel), `host ${rel}`);
      }
      // A sandbox that comes back through restore is not proven fresh.
      for (const rel of PROVIDER_LOGIN_STORES) {
        await mkdir(dirname(join(sandboxChatContextRoot, rel)), { recursive: true });
        await writeFile(join(sandboxChatContextRoot, rel), `sandbox ${rel}`);
      }

      const restored = await restorePersistentWorkspaceToSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot,
        sandboxChatContextRoot,
      });

      expect(restored.completion).toBe("completed");
      expect(await readFile(join(sandboxChatContextRoot, ".claude/projects/-w/session.jsonl"), "utf8")).toBe(
        "host .claude/projects/-w/session.jsonl",
      );
      for (const rel of PROVIDER_LOGIN_STORES) {
        expect({ rel, sandbox: existsSync(join(sandboxChatContextRoot, rel)) }).toEqual({ rel, sandbox: false });
        expect({ rel, host: existsSync(join(chatContextRoot, rel)) }).toEqual({ rel, host: false });
      }
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("the context pull never brings a provider login store back to the host", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-login-store-pull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-context-login-store-pull-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = makeLocalSandbox();
    const kept = [".claude/projects/-w/session.jsonl", ".codex/sessions/rollout.jsonl", ".cursor/mcp.json"];

    try {
      await mkdir(sandboxProjectRoot, { recursive: true });
      for (const rel of [...PROVIDER_LOGIN_STORES, ...kept]) {
        await mkdir(dirname(join(sandboxChatContextRoot, rel)), { recursive: true });
        await writeFile(join(sandboxChatContextRoot, rel), rel);
      }

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        sandboxProjectRoot,
        sandboxChatContextRoot,
        allowHostDeletions: false,
      });

      // The sandbox find leaves the stores out, so the host predicate never sees
      // a path it refuses, which would discard the whole context pull.
      expect(Object.keys(pulled.skipped).filter((reason) => reason.startsWith("manifest"))).toEqual([]);
      for (const rel of kept) expect(await readFile(join(chatContextRoot, rel), "utf8")).toBe(rel);
      for (const rel of PROVIDER_LOGIN_STORES) {
        expect({ rel, host: existsSync(join(chatContextRoot, rel)) }).toEqual({ rel, host: false });
      }
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("a push over one stage's file budget copies the rest in later stages and a no-op pull deletes nothing", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-over-cap-push-unchanged-");
    const paths = Array.from({ length: TEST_BRIDGE_MAX_FILES * 2 + 1 }, (_, index) =>
      join(ws, `project-${String(index).padStart(5, "0")}.txt`),
    );
    for (let offset = 0; offset < paths.length; offset += 500) {
      await Promise.all(paths.slice(offset, offset + 500).map((path) => writeFile(path, `bytes-${basename(path)}`)));
    }
    const sb = makeMemSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { limitsForTestOnly: TEST_BRIDGE_LIMITS });
      const sandboxAfterPush = [...sb.fs.entries()].map(([path, bytes]): [string, Buffer] => [
        path,
        Buffer.from(bytes),
      ]);

      // Three stages of at most 64 files. A single-pass push stopped after the
      // first 64 and reported `incomplete`; the rest never reached the sandbox.
      expect(pushed.completion).toBe("completed");
      expect(pushed.count).toBe(paths.length);
      expect(pushed.skipped.file_count_cap).toBeUndefined();
      expect(pushed.failedPaths).toEqual([]);
      expect(paths.every((path) => sb.fs.get(path)?.toString() === `bytes-${basename(path)}`)).toBe(true);
      expect(pushed.deletionBaseline?.project.selectionComplete).toBe(true);
      expect(pushed.deletionBaseline?.project.incompleteness).toBeUndefined();
      expect(pushed.deletionBaseline?.project.files.map((file) => file.path).sort()).toEqual(
        paths.map((path) => basename(path)),
      );

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: true,
        pushFailedPaths: pushed.failedPaths,
        pushDeletionBaseline: pushed.deletionBaseline,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });

      expect([...sb.fs.entries()]).toEqual(sandboxAfterPush);
      expect(pulled.deleted).toBe(0);
      expect(pulled.deletedPaths).toEqual([]);
      expect(pulled.deletedDirectoryPaths).toEqual([]);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  }, 30_000);

  test("a push over one stage's byte budget copies the rest in later stages", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-over-byte-cap-push-");
    // Five 4-byte files through an 8-byte stage. `total_cap` is the budget every
    // measured production incident stopped at, on a project over 1 GiB.
    const files = {
      "a.txt": "aaaa",
      "b.txt": "bbbb",
      "nested/c.txt": "cccc",
      "nested/deep/d.txt": "dddd",
      "e.txt": "eeee",
    };
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(ws, name)), { recursive: true });
      await writeFile(join(ws, name), content);
    }
    const sb = makeMemSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { limitsForTestOnly: { maxFiles: 64, maxBytes: 8 } });

      expect(pushed.completion).toBe("completed");
      expect(pushed.bytes).toBe(20);
      expect(pushed.skipped.total_cap).toBeUndefined();
      for (const [name, content] of Object.entries(files)) {
        expect(sb.fs.get(join(ws, name))?.toString()).toBe(content);
      }
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("a staged push lets the pull delete a file past the host content page", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-staged-push-delete-");
    for (const name of ["a", "b", "c", "d"]) await writeFile(join(ws, `${name}.txt`), name.repeat(4));
    const sb = makeMemSandbox();
    const limits = { maxFiles: 64, maxBytes: 8 };

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { limitsForTestOnly: limits });
      expect(pushed.completion).toBe("completed");
      // The pull's host snapshot holds 8 bytes, so `d.txt` is past it.
      sb.fs.delete(join(ws, "d.txt"));
      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: true,
        pushFailedPaths: pushed.failedPaths,
        pushDeletionBaseline: pushed.deletionBaseline,
        limitsForTestOnly: limits,
      });

      expect(pulled.skipped.total_cap).toBeGreaterThan(0);
      expect(pulled.deletedPaths).toEqual(["d.txt"]);
      expect(pulled.skipped.delete_failed ?? 0).toBe(0);
      await expect(readFile(join(ws, "d.txt"))).rejects.toThrow();
      expect(await readFile(join(ws, "a.txt"), "utf8")).toBe("aaaa");
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("withholds all deletion consumers after an incomplete push", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-incomplete-push-delete-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const contextSurvivor = join(chatContextRoot, "session.jsonl");
    const internalSurvivor = join(ws, ".studio/refs/references/brief.pdf");
    const directorySurvivor = join(ws, "empty-survivor");
    const regularSurvivor = join(ws, "oversized.bin");
    await mkdir(dirname(internalSurvivor), { recursive: true });
    await mkdir(directorySurvivor, { recursive: true });
    await writeFile(contextSurvivor, "context");
    await writeFile(internalSurvivor, "internal");
    await writeFile(join(ws, "index.html"), "<html>");
    // Over the per-file cap: the one incompleteness no later stage can clear.
    await writeFile(regularSurvivor, "");
    await truncate(regularSurvivor, MAX_BRIDGE_FILE_BYTES + 1);
    const sb = makeMemSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, {
        chatContextRoot,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });

      expect(pushed.completion).toBe("incomplete");
      expect(pushed.skipped.oversized).toBe(1);
      expect(pushed.deletionBaseline?.project.selectionComplete).toBe(false);

      // The oversized survivor is absent because the push never transferred it,
      // not because the agent deleted it. Remove one path from each other
      // deletion consumer to lock the same incomplete-baseline fail-closed rule.
      expect(sb.fs.has(regularSurvivor)).toBe(false);
      expect(sb.fs.has(internalSurvivor)).toBe(true);
      expect(sb.fs.has(contextSurvivor)).toBe(true);
      sb.fs.delete(internalSurvivor);
      sb.fs.delete(contextSurvivor);

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        allowHostDeletions: true,
        pushFailedPaths: pushed.failedPaths,
        pushDeletionBaseline: pushed.deletionBaseline,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });

      expect((await lstat(regularSurvivor)).size).toBe(MAX_BRIDGE_FILE_BYTES + 1);
      expect(await readFile(internalSurvivor, "utf-8")).toBe("internal");
      expect(await readFile(contextSurvivor, "utf-8")).toBe("context");
      expect((await lstat(directorySurvivor)).isDirectory()).toBe(true);
      expect(pulled.deleted).toBe(0);
      expect(pulled.deletedPaths).toEqual([]);
      expect(pulled.deletedDirectoryPaths).toEqual([]);
      expect(pulled.completion).toBe("incomplete");
      expect(pulled.skipped.delete_unsafe_truncated).toBeGreaterThanOrEqual(1);
      expect(pulled.truncation).toMatchObject({
        kind: "structural",
        oversized: 1,
        manifestComplete: false,
        deletionAuthorized: false,
      });
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  }, 30_000);

  test("fails closed before provider use when active chat context is oversized", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-oversized-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "oversized.bin"), "");
    await truncate(join(chatContextRoot, "oversized.bin"), MAX_BRIDGE_FILE_BYTES + 1);
    const sb = makeMemSandbox();

    await expect(pushWorkspaceToSandbox(sb, ws, { chatContextRoot })).rejects.toThrow(
      "active chat context push is incomplete",
    );
    expect(sb.fs.size).toBe(0);
  });

  test("retains the project descriptor when context transfer removes its pathname", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-before-project-failure-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "required provider state");
    const sb = makeMemSandbox();
    const writeFileReal = sb.writeFile.bind(sb);
    sb.writeFile = async (path, content, mode) => {
      await writeFileReal(path, content, mode);
      if (path === join(chatContextRoot, "session.jsonl")) {
        await rm(ws, { recursive: true });
      }
    };

    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });

    expect(pushed.completion).toBe("completed");
    expect(pushed.count).toBe(1);
    expect(pushed.deletionBaseline?.project.files).toEqual([]);
    expect(pushed.deletionBaseline?.project.selectionComplete).toBe(true);
    expect(pushed.failedPaths.some((failedPath) => failedPath.root === "project")).toBe(false);
    expect(sb.fs.get(join(chatContextRoot, "session.jsonl"))?.toString()).toBe("required provider state");
  });

  test("fails closed on an unsafe active-context leaf", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-unsafe-leaf-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const outside = await mkdtemp(join(tmpdir(), "bridge-context-unsafe-leaf-outside-"));
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(join(outside, "secret.txt"), join(chatContextRoot, "session.jsonl"));

    await expect(pushWorkspaceToSandbox(makeMemSandbox(), ws, { chatContextRoot })).rejects.toThrow(
      "active chat context push is incomplete",
    );
  });

  test("reports an unsafe required chat-context leaf as an incomplete persistent restore", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-context-unsafe-leaf-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const outside = await mkdtemp(join(tmpdir(), "bridge-restore-context-unsafe-leaf-outside-"));
    await writeFile(join(outside, "session.jsonl"), "outside provider state");
    await symlink(join(outside, "session.jsonl"), join(chatContextRoot, "session.jsonl"));

    try {
      const restored = await restorePersistentWorkspaceToSandbox(makeMemSandbox(), ws, { chatContextRoot });

      expect(restored.completion).toBe("incomplete");
      expect(restored.incompleteRoot).toBe("chat_context");
      expect(restored.skipped.read_failed).toBe(1);
      expect(restored.failedPaths).toEqual([{ root: "chat_context", path: "session.jsonl", reason: "read_failed" }]);
    } finally {
      await rm(outside, { recursive: true, force: true });
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
    }
  });

  test("pushes an active chat context nested at any folder depth", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-depth-push-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const deep = Array.from({ length: 200 }, (_, index) => `d${index}`).join("/");
    await mkdir(join(chatContextRoot, deep), { recursive: true });
    await writeFile(join(chatContextRoot, deep, "session.jsonl"), "deep");
    const sb = makeMemSandbox();

    const result = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });

    expect(sb.fs.get(join(chatContextRoot, deep, "session.jsonl"))?.toString()).toBe("deep");
    expect(result.failedPaths).toEqual([]);
  });

  test("a host chat context larger than one content page remains a valid pull baseline", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-entry-cap-pull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = Array.from({ length: TEST_BRIDGE_MAX_FILES + 1 }, (_, index) =>
      join(chatContextRoot, `state-${String(index).padStart(5, "0")}.jsonl`),
    );
    for (let offset = 0; offset < paths.length; offset += 500) {
      await Promise.all(paths.slice(offset, offset + 500).map((path) => writeFile(path, "")));
    }
    try {
      const result = await pullWorkspaceFromSandbox(makeMemSandbox(), ws, {
        chatContextRoot,
        allowHostDeletions: false,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });
      expect(result.skipped.file_count_cap).toBeUndefined();
      expect(result.failedPaths).toEqual([]);
    } finally {
      await rm(dirname(dirname(ws)), { recursive: true, force: true });
    }
    // 120s, not 15s: the fixture creates thousands of context entries on disk,
    // which a shared CI runner serves far slower than a dev machine —
    // the same latency class as the archive-path budgets above.
  }, 120_000);

  test("rejects multiply-linked project files instead of bridging an aliased inode", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-project-hardlink-"));
    const outside = await mkdtemp(join(tmpdir(), "bridge-project-hardlink-outside-"));
    await writeFile(join(outside, "shared.txt"), "outside");
    await link(join(outside, "shared.txt"), join(ws, "shared.txt"));
    const sb = makeMemSandbox();

    const result = await pushWorkspaceToSandbox(sb, ws);

    expect(sb.fs.has(join(ws, "shared.txt"))).toBe(false);
    expect(result.skipped.read_failed).toBe(1);
    expect(result.failedPaths).toEqual([{ root: "project", path: "shared.txt", reason: "read_failed" }]);

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: result.failedPaths,
      pushDeletionBaseline: result.deletionBaseline,
    });
    expect(pulled.truncation).toMatchObject({
      kind: "structural",
      deletionAuthorized: false,
      readFailed: 1,
    });
  });

  test("mirrors non-ignored host files into the same path in the sandbox", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-push-"));
    await writeFile(join(ws, "brief.md"), "build a page");
    await mkdir(join(ws, "references"), { recursive: true });
    await writeFile(join(ws, "references", "ref.png"), Buffer.from([1, 2, 3]));
    await mkdir(join(ws, ".git"), { recursive: true });
    await writeFile(join(ws, ".git", "config"), "secret");
    await mkdir(join(ws, "node_modules"), { recursive: true });
    await writeFile(join(ws, "node_modules", "x.js"), "dep");

    const sb = makeMemSandbox();
    const result = await pushWorkspaceToSandbox(sb, ws);

    expect(sb.fs.get(join(ws, "brief.md"))?.toString()).toBe("build a page");
    expect(sb.fs.get(join(ws, "references", "ref.png"))).toEqual(Buffer.from([1, 2, 3]));
    expect(sb.fs.get(join(ws, ".git", "config"))?.toString()).toBe("secret");
    expect(sb.fs.get(join(ws, "node_modules", "x.js"))?.toString()).toBe("dep");
    expect(result.count).toBe(4);
  });

  test("round-trips .env and nested .npmrc as descriptor-bound project files", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-project-dotfiles-"));
    await writeFile(join(ws, ".env"), "MODE=before");
    await mkdir(join(ws, "config"), { recursive: true });
    await writeFile(join(ws, "config", ".npmrc"), "registry=before");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    expect(sb.fs.get(join(ws, ".env"))?.toString()).toBe("MODE=before");
    expect(sb.fs.get(join(ws, "config", ".npmrc"))?.toString()).toBe("registry=before");

    sb.fs.set(join(ws, ".env"), Buffer.from("MODE=after"));
    sb.fs.set(join(ws, "config", ".npmrc"), Buffer.from("registry=after"));
    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, ".env"), "utf8")).toBe("MODE=after");
    expect(await readFile(join(ws, "config", ".npmrc"), "utf8")).toBe("registry=after");
    expect(pulled.changedPaths).toEqual([".env", "config/.npmrc"]);
  });

  test("canonical project carries user dot paths while its active chat context stays separate", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-project-all-paths-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = [".git/config", ".claude/skills/project/SKILL.md", ".codex/settings.json", ".session.jsonl"];
    for (const path of paths) {
      await mkdir(dirname(join(ws, path)), { recursive: true });
      await writeFile(join(ws, path), "before");
    }
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    for (const path of paths) expect(sb.fs.get(join(ws, path))?.toString()).toBe("before");
    for (const path of paths) sb.fs.set(join(ws, path), Buffer.from("after"));
    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      allowHostDeletions: false,
      pushFailedPaths: pushed.failedPaths,
    });
    for (const path of paths) {
      expect(await readFile(join(ws, path), "utf8")).toBe("after");
      expect(pulled.changedPaths).toContain(path);
    }
  });

  test("skips files over the per-file byte cap", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-cap-"));
    await writeFile(join(ws, "big.bin"), "");
    await truncate(join(ws, "big.bin"), MAX_BRIDGE_FILE_BYTES + 1);
    await writeFile(join(ws, "small.txt"), "ok");
    const sb = makeMemSandbox();
    const result = await pushWorkspaceToSandbox(sb, ws);
    expect(sb.fs.has(join(ws, "big.bin"))).toBe(false);
    expect(sb.fs.get(join(ws, "small.txt"))?.toString()).toBe("ok");
    expect(result.skipped.oversized).toBe(1);

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: result.failedPaths,
      pushDeletionBaseline: result.deletionBaseline,
    });
    expect(await Bun.file(join(ws, "big.bin")).exists()).toBe(true);
    expect(pulled.truncation).toMatchObject({
      kind: "structural",
      deletionAuthorized: false,
      oversized: 1,
    });
  });

  test("the bridge has project and chat context roots", () => {
    expect(WORKSPACE_BRIDGE_ROOT_KINDS).toEqual(["project", "chat_context"]);
  });

  test("round-trips only the exact legacy provider-state tree", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-legacy-provider-state-"));
    const statePath = join(ws, LEGACY_PROVIDER_STATE_ROOT, "claude", "projects", "session.jsonl");
    const unrelatedDotPath = join(ws, ".claude", "customer-state.json");
    await mkdir(dirname(statePath), { recursive: true });
    await mkdir(dirname(unrelatedDotPath), { recursive: true });
    await writeFile(statePath, "before");
    await writeFile(unrelatedDotPath, "never bridge");
    const sb = makeMemSandbox();

    await pushWorkspaceToSandbox(sb, ws);
    expect(sb.fs.get(statePath)?.toString()).toBe("before");
    expect(sb.fs.get(unrelatedDotPath)?.toString()).toBe("never bridge");

    sb.fs.set(statePath, Buffer.from("after"));
    sb.fs.set(join(ws, LEGACY_PROVIDER_STATE_ROOT, "codex", "thread.jsonl"), Buffer.from("new thread"));
    sb.fs.set(join(ws, ".cursor", "attacker.json"), Buffer.from("never pull"));
    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(await readFile(statePath, "utf8")).toBe("after");
    expect(await readFile(join(ws, LEGACY_PROVIDER_STATE_ROOT, "codex", "thread.jsonl"), "utf8")).toBe("new thread");
    expect(await readFile(join(ws, ".cursor", "attacker.json"), "utf8")).toBe("never pull");
    expect(result.changedPaths).toContain(`${LEGACY_PROVIDER_STATE_ROOT}/claude/projects/session.jsonl`);
  });

  test("a held fence lost after pull starts stops the next host file write", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-held-fence-"));
    const path = join(ws, "index.html");
    await writeFile(path, "host");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    sb.fs.set(path, Buffer.from("sandbox"));
    let checks = 0;

    await expect(
      pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: false,
        assertHostWriteAllowed: () => {
          checks += 1;
          if (checks > 1) throw new Error("Project move lock lost");
        },
      }),
    ).rejects.toThrow("Project move lock lost");

    expect(checks).toBeGreaterThan(1);
    expect(await readFile(path, "utf8")).toBe("host");
  });

  test("reports an oversized file under a formerly reserved project root", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-legacy-state-oversized-"));
    const statePath = join(ws, LEGACY_PROVIDER_STATE_ROOT, "claude", "huge.jsonl");
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, "");
    await truncate(statePath, MAX_BRIDGE_FILE_BYTES + 1);

    try {
      const result = await pushWorkspaceToSandbox(makeMemSandbox(), ws);

      expect(result.failedPaths).toContainEqual({
        root: "project",
        path: `${LEGACY_PROVIDER_STATE_ROOT}/claude/huge.jsonl`,
        reason: "oversized",
      });
      expect(JSON.stringify(result.failedPaths)).not.toContain("[object Object]");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("round-trips project-owned .studio/refs like an ordinary dot-directory", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-internal-seeds-"));
    const internalPath = join(ws, ".studio/refs/imports/brand/guide.md");
    await mkdir(dirname(internalPath), { recursive: true });
    await writeFile(internalPath, "trusted seed");
    await mkdir(join(ws, ".private"), { recursive: true });
    await writeFile(join(ws, ".private/setting.txt"), "project setting");
    const sb = makeMemSandbox();

    const cold = await pushWorkspaceToSandbox(sb, ws);
    expect(sb.fs.get(internalPath)?.toString()).toBe("trusted seed");
    expect(sb.fs.get(join(ws, ".private/setting.txt"))?.toString()).toBe("project setting");

    sb.fs.set(internalPath, Buffer.from("sandbox mutation"));
    sb.fs.set(join(ws, ".studio/refs/imports/brand/agent-created.md"), Buffer.from("sandbox-only"));
    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      pushFailedPaths: cold.failedPaths,
      pushDeletionBaseline: cold.deletionBaseline,
    });
    expect(await readFile(internalPath, "utf8")).toBe("sandbox mutation");
    expect(await readFile(join(ws, ".studio/refs/imports/brand/agent-created.md"), "utf8")).toBe("sandbox-only");
    expect(pulled.changedPaths).toContain(".studio/refs/imports/brand/guide.md");
    expect(pulled.changedPaths).toContain(".studio/refs/imports/brand/agent-created.md");
  });

  test("pushes every project-owned .somic file and ordinary dotfiles", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-gate-"));
    await writeFile(join(ws, "brief.md"), "build a video");
    await mkdir(join(ws, ".somic"), { recursive: true });
    await writeFile(join(ws, ".somic", "workspace-apps.json"), `{"apps":["video-studio"]}`);
    await writeFile(join(ws, ".somic", "other.json"), "not allowlisted");
    await writeFile(join(ws, ".env"), "SECRET=1");

    const sb = makeMemSandbox();
    const result = await pushWorkspaceToSandbox(sb, ws);

    expect(sb.fs.get(join(ws, ".somic", "workspace-apps.json"))?.toString()).toBe(`{"apps":["video-studio"]}`);
    expect(sb.fs.get(join(ws, ".somic", "other.json"))?.toString()).toBe("not allowlisted");
    expect(sb.fs.get(join(ws, ".env"))?.toString()).toBe("SECRET=1");
    expect(result.count).toBe(4);
  });

  test("absent gate file pushes nothing extra (no error, no dotfiles)", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-nogate-"));
    await writeFile(join(ws, "brief.md"), "plain task");

    const sb = makeMemSandbox();
    const result = await pushWorkspaceToSandbox(sb, ws);

    expect(result.count).toBe(1);
    expect([...sb.fs.keys()]).toEqual([join(ws, "brief.md")]);
  });

  test("warm incremental push skips host files whose provenance digest still matches", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-skip-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(0);
    expect(incremental.skipped.digest_match).toBe(1);
    expect(sb.fs.has(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).toBe(false);
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
  });

  test("warm incremental push trusts a new handle for the same live sandbox session", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-new-handle-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const firstHandle = makeMemSandbox();
    await pushWorkspaceToSandbox(firstHandle, ws);
    await pullWorkspaceFromSandbox(firstHandle, ws);
    const nextHandle = makeMemSandbox({ [join(ws, "brief.md")]: "unchanged" });

    const incremental = await pushWorkspaceToSandbox(nextHandle, ws, { incremental: true });

    expect(incremental.count).toBe(0);
    expect(incremental.skipped.digest_match).toBe(1);
  });

  test("warm incremental push rejects provenance from a different live sandbox session", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-other-session-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const firstHandle = makeMemSandbox();
    await pushWorkspaceToSandbox(firstHandle, ws);
    await pullWorkspaceFromSandbox(firstHandle, ws);
    const nextHandle = makeMemSandbox({ [join(ws, "brief.md")]: "unchanged" }, (path) => path, {
      runtimeSessionId: "different-session",
    });

    const incremental = await pushWorkspaceToSandbox(nextHandle, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
  });

  test("warm incremental push rejects provenance from a different sandbox name", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-other-name-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const firstHandle = makeMemSandbox();
    await pushWorkspaceToSandbox(firstHandle, ws);
    await pullWorkspaceFromSandbox(firstHandle, ws);
    const nextHandle = makeMemSandbox({ [join(ws, "brief.md")]: "unchanged" }, (path) => path, { name: "other" });

    const incremental = await pushWorkspaceToSandbox(nextHandle, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
  });

  test("warm incremental push rejects a version 2 provenance record once", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-v2-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(
      join(ws, WORKSPACE_PUSH_PROVENANCE_FILE),
      JSON.stringify({
        version: 2,
        digestAlgorithm: "sha256",
        roots: [
          { kind: "project", files: [{ path: "brief.md", digest: sha256Hex("unchanged") }] },
          { kind: "chat_context", files: [] },
        ],
      }),
    );

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
  });

  test("a handle without a runtime session id never writes or trusts provenance", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-no-session-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    const sb = makeMemSandbox({}, (path) => path, { runtimeSessionId: null });
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
  });

  test("on a persistent sandbox a follow-up push of an unchanged chat sends no file", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-follow-up-zero-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-follow-up-zero-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sandboxChatContextRoot = join(sandboxRoot, "context");
    const sb = { ...makeLocalSandbox(), runtimeSessionId: "persistent-vm" };
    // What the host rewrites into every chat context each turn (all providers'
    // trees), beside real chat state.
    const trees = {
      ".claude/skills/brand/SKILL.md": "brand",
      ".codex/skills/brand/SKILL.md": "brand",
      ".codex/agents/researcher.toml": "role",
      ".opencode/skills/brand/SKILL.md": "brand",
    };
    const refreshTrees = async () => {
      for (const [rel, content] of Object.entries(trees)) {
        await mkdir(dirname(join(chatContextRoot, rel)), { recursive: true });
        await writeFile(join(chatContextRoot, rel), content);
      }
    };
    const options = { chatContextRoot, sandboxProjectRoot, sandboxChatContextRoot };

    try {
      await writeFile(join(ws, "index.html"), "<h1>site</h1>");
      await mkdir(join(chatContextRoot, ".claude/projects/-w"), { recursive: true });
      await writeFile(join(chatContextRoot, ".claude/projects/-w/session.jsonl"), "turn 1");
      await refreshTrees();

      const first = await pushWorkspaceToSandbox(sb, ws, options);
      // The capability seed, not the bridge, owns these trees in the sandbox:
      // a Claude turn's seed keeps only Claude's.
      for (const rel of Object.keys(trees)) {
        expect({ rel, pushed: existsSync(join(sandboxChatContextRoot, rel)) }).toEqual({ rel, pushed: false });
      }
      await mkdir(join(sandboxChatContextRoot, ".claude/skills/brand"), { recursive: true });
      await writeFile(join(sandboxChatContextRoot, ".claude/skills/brand/SKILL.md"), "brand");

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        ...options,
        allowHostDeletions: true,
        pushDeletionBaseline: first.deletionBaseline,
      });
      expect(pulled.deleted).toBe(0);
      await refreshTrees();
      const followUp = await pushWorkspaceToSandbox(sb, ws, { ...options, incremental: true });

      expect(followUp.count).toBe(0);
      for (const [rel, content] of Object.entries(trees)) {
        expect(await readFile(join(chatContextRoot, rel), "utf-8")).toBe(content);
      }
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("a task-mode push, pull, and warm follow-up push keep .git and node_modules on the host", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-task-mode-dot-dirs-");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-task-mode-dot-dirs-sandbox-"));
    const kept = { ".git/HEAD": "ref: refs/heads/main\n", "node_modules/x/index.js": "module.exports = 1;\n" };
    for (const [rel, content] of Object.entries(kept)) {
      await mkdir(dirname(join(ws, rel)), { recursive: true });
      await writeFile(join(ws, rel), content);
    }
    await writeFile(join(ws, "brief.md"), "brief");
    const sb = { ...makeLocalSandbox(), runtimeSessionId: "local-session" };

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandboxRoot });
      await writeFile(join(sandboxRoot, "brief.md"), "edited");
      await pullWorkspaceFromSandbox(sb, ws, {
        sandboxProjectRoot: sandboxRoot,
        allowHostDeletions: true,
        pushDeletionBaseline: pushed.deletionBaseline,
      });
      const followUp = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandboxRoot, incremental: true });

      expect(followUp.skipped.digest_match).toBeGreaterThan(0);
      expect(await readFile(join(ws, "brief.md"), "utf-8")).toBe("edited");
      for (const [rel, content] of Object.entries(kept)) {
        expect(await readFile(join(ws, rel), "utf-8")).toBe(content);
      }
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("warm incremental push sends host edits and skips unchanged files", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-host-edit-"));
    await writeFile(join(ws, "changed.md"), "before");
    await writeFile(join(ws, "unchanged.md"), "same");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, "changed.md"), "after");

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBe(1);
    expect(sb.fs.get(join(ws, "changed.md"))?.toString()).toBe("after");
  });

  test("delta pull provenance covers the complete manifest rather than only archived content", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-delta-provenance-count-"));
    await writeFile(join(ws, "a.txt"), "a");
    await writeFile(join(ws, "b.txt"), "b");
    const sb = makeMemSandbox({ [join(ws, "a.txt")]: "a", [join(ws, "b.txt")]: "b" });

    const pulled = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });
    const raw = JSON.parse(await readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE), "utf-8")) as {
      roots: Array<{ kind: string; files: unknown[] }>;
    };
    const project = raw.roots.find((root) => root.kind === "project");

    expect(sb.archiveSelections.get("task_project")).toEqual([]);
    expect(pulled.count).toBe(0);
    expect(project?.files).toHaveLength(2);
    const nextPush = await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    expect(nextPush.count).toBe(0);
    expect(nextPush.skipped.digest_match).toBe(2);
  });

  test("a changed project dotfile joins regular and chat-context provenance", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-seed-provenance-");
    const chatContextRoot = await publishTestChatContext(ws, "first-chat");
    const regularPath = join(ws, "index.html");
    const seedPath = join(ws, ".studio/refs/references/brief.txt");
    const contextPath = join(chatContextRoot, ".codex/session.jsonl");
    await writeFile(regularPath, "unchanged regular");
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, "trusted seed");
    await mkdir(dirname(contextPath), { recursive: true });
    await writeFile(contextPath, "unchanged context");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    sb.fs.set(seedPath, Buffer.from("sandbox seed edit"));

    await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(seedPath, "utf-8")).toBe("sandbox seed edit");
    const provenance = parseWorkspacePushProvenance(
      await readFile(join(chatContextRoot, WORKSPACE_PUSH_PROVENANCE_FILE), "utf-8"),
    );
    expect(provenance?.project).toEqual(
      new Map([
        [".studio/refs/references/brief.txt", sha256Hex("sandbox seed edit")],
        ["index.html", sha256Hex("unchanged regular")],
      ]),
    );
    expect(provenance?.chatContext).toEqual(new Map([[".codex/session.jsonl", sha256Hex("unchanged context")]]));
    expect(provenance?.name).toBe("mem");
    expect(provenance?.runtimeSessionId).toBe("mem-session");

    const nextPush = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot, incremental: true });

    expect(nextPush.count).toBe(0);
    expect(nextPush.skipped.digest_match).toBe(3);
    expect(sb.fs.get(seedPath)?.toString()).toBe("sandbox seed edit");
  });

  test("an unhashable entry omits only baseline-dependent provenance", () => {
    const applied = Buffer.from("applied bytes");
    const baseline = Buffer.from("baseline bytes");
    const context = Buffer.from("context bytes");

    expect(
      buildWorkspacePullProvenanceEntries({
        manifestEntries: [
          { path: "applied.txt", size: applied.byteLength, digest: "0".repeat(64) },
          { path: "baseline.txt", size: baseline.byteLength, digest: sha256Hex(baseline) },
        ],
        manifestComplete: true,
        manifestDigestComplete: false,
        appliedFiles: [{ path: "applied.txt", content: applied }],
        baselineFiles: [{ path: "baseline.txt", content: baseline }],
      }),
    ).toEqual([{ path: "applied.txt", digest: sha256Hex(applied) }]);
    expect(
      buildWorkspacePullProvenanceEntries({
        manifestEntries: [{ path: "session.jsonl", size: context.byteLength, digest: sha256Hex(context) }],
        manifestComplete: true,
        manifestDigestComplete: true,
        appliedFiles: [],
        baselineFiles: [{ path: "session.jsonl", content: context }],
      }),
    ).toEqual([{ path: "session.jsonl", digest: sha256Hex(context) }]);
  });

  test("dual-root bridge keeps host provenance independent without adopting sandbox provider state", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-chat-provenance-");
    const firstContext = resolveChatContextRoot(ws, "first-chat");
    const secondContext = resolveChatContextRoot(ws, "second-chat");
    await publishTestChatContext(ws, "first-chat");
    await publishTestChatContext(ws, "second-chat");
    await writeFile(join(ws, "brief.md"), "shared project file");
    await mkdir(join(firstContext, ".codex"), { recursive: true });
    await mkdir(join(secondContext, ".codex"), { recursive: true });
    await writeFile(join(firstContext, ".codex/session.jsonl"), "first");
    await writeFile(join(secondContext, ".codex/session.jsonl"), "second");
    const sb = makeMemSandbox();

    await pushWorkspaceToSandbox(sb, ws, { chatContextRoot: firstContext });
    expect(sb.fs.get(join(firstContext, ".codex/session.jsonl"))?.toString()).toBe("first");
    expect(sb.fs.has(join(secondContext, ".codex/session.jsonl"))).toBe(false);
    expect([...sb.fs.keys()].some((path) => path.includes(`${join(ws, ".context")}/`))).toBe(false);
    const firstPull = await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot: firstContext });
    await pushWorkspaceToSandbox(sb, ws, { chatContextRoot: secondContext });
    const secondPull = await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot: secondContext });

    expect(sb.fs.get(join(ws, "brief.md"))?.toString()).toBe("shared project file");
    expect(firstPull.changedPaths).toEqual([]);
    expect(secondPull.changedPaths).toEqual([]);
    expect(await Bun.file(join(firstContext, WORKSPACE_PUSH_PROVENANCE_FILE)).exists()).toBe(true);
    expect(await Bun.file(join(secondContext, WORKSPACE_PUSH_PROVENANCE_FILE)).exists()).toBe(true);
    expect(await Bun.file(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE)).exists()).toBe(false);
  });

  test("concurrent external chats retain independent host-side regular-file provenance", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-chat-provenance-concurrent-");
    const firstContext = await publishTestChatContext(ws, "first-chat");
    const secondContext = await publishTestChatContext(ws, "second-chat");
    await writeFile(join(ws, "shared-a.txt"), "a");
    await writeFile(join(ws, "shared-b.txt"), "b");
    const sb = makeMemSandbox({
      [join(ws, "shared-a.txt")]: "a",
      [join(ws, "shared-b.txt")]: "b",
    });

    const pulls = await Promise.all([
      pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false, chatContextRoot: firstContext }),
      pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false, chatContextRoot: secondContext }),
    ]);
    expect(pulls.map((pull) => pull.changedPaths)).toEqual([[], []]);
    expect((await readFile(join(firstContext, WORKSPACE_PUSH_PROVENANCE_FILE), "utf-8")).includes("shared-a.txt")).toBe(
      true,
    );
    expect(
      (await readFile(join(secondContext, WORKSPACE_PUSH_PROVENANCE_FILE), "utf-8")).includes("shared-b.txt"),
    ).toBe(true);
    const [firstPush, secondPush] = await Promise.all([
      pushWorkspaceToSandbox(sb, ws, { incremental: true, chatContextRoot: firstContext }),
      pushWorkspaceToSandbox(sb, ws, { incremental: true, chatContextRoot: secondContext }),
    ]);

    expect(firstPush.count).toBe(0);
    expect(secondPush.count).toBe(0);
    expect(firstPush.skipped.digest_match).toBe(2);
    expect(secondPush.skipped.digest_match).toBe(2);
  });

  test("dual-root pull adopts only the exact external chat context", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-chat-context-scope-");
    const firstContext = await publishTestChatContext(ws, "first-chat");
    const secondContext = await publishTestChatContext(ws, "second-chat");
    const sb = makeMemSandbox({
      [join(ws, "shared.txt")]: "shared",
      [join(firstContext, ".codex", "session.jsonl")]: "first",
      [join(secondContext, ".codex", "session.jsonl")]: "second",
      [join(ws, ".context", "first-chat", ".codex", "forged.jsonl")]: "forged",
    });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      chatContextRoot: firstContext,
    });

    expect(await readFile(join(ws, "shared.txt"), "utf-8")).toBe("shared");
    expect(await readFile(join(firstContext, ".codex", "session.jsonl"), "utf-8")).toBe("first");
    await expect(readFile(join(secondContext, ".codex", "session.jsonl"))).rejects.toThrow();
    await expect(readFile(join(firstContext, ".codex", "forged.jsonl"))).rejects.toThrow();
    expect(result.count).toBe(3);
    expect(result.changedPaths).toEqual([".context/first-chat/.codex/forged.jsonl", "shared.txt"]);
  });

  test("scoped host provenance skips unchanged regular bytes without adopting provider state", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-chat-incremental-");
    const chatContextRoot = await publishTestChatContext(ws, "first-chat");
    await writeFile(join(ws, "shared.txt"), "before");
    const sb = makeMemSandbox();

    await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot });
    const unchanged = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot, incremental: true });
    expect(unchanged.count).toBe(0);
    expect(unchanged.skipped.digest_match).toBe(1);

    await writeFile(join(ws, "shared.txt"), "after");
    const changed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot, incremental: true });
    expect(changed.count).toBe(1);
    expect(changed.skipped.digest_match).toBeUndefined();
    expect(sb.fs.get(join(ws, "shared.txt"))?.toString()).toBe("after");
  });

  test("scoped provenance never follows a planted manifest symlink", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-chat-provenance-symlink-");
    const chatContextRoot = resolveChatContextRoot(ws, "first-chat");
    const outside = await mkdtemp(join(tmpdir(), "bridge-chat-provenance-outside-"));
    const provenancePath = join(chatContextRoot, WORKSPACE_PUSH_PROVENANCE_FILE);
    const outsidePath = join(outside, "keep.json");
    await publishTestChatContext(ws, "first-chat");
    await mkdir(dirname(provenancePath), { recursive: true, mode: 0o700 });
    await writeFile(join(ws, "shared.txt"), "trusted");
    await writeFile(outsidePath, '{"attacker":"unchanged"}');
    await symlink(outsidePath, provenancePath);
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot, incremental: true });

    expect(pushed.count).toBe(1);
    expect(pushed.skipped.digest_match).toBeUndefined();
    expect(await readFile(outsidePath, "utf-8")).toBe('{"attacker":"unchanged"}');
  });

  test("warm incremental push transfers changed host bytes instead of trusting an old digest", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-change-"));
    await writeFile(join(ws, "brief.md"), "before");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, "brief.md"), "after");

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
    expect(sb.fs.get(join(ws, "brief.md"))?.toString()).toBe("after");
  });

  test("warm incremental push removes host-deleted files but keeps VM-created files unknown to provenance", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-host-delete-"));
    await writeFile(join(ws, "a.txt"), "pulled");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await unlink(join(ws, "a.txt"));
    sb.fs.set(join(ws, "b.txt"), Buffer.from("created on VM"));

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.deleted).toBe(1);
    expect(incremental.deletedPaths).toEqual(["a.txt"]);
    expect(sb.fs.has(join(ws, "a.txt"))).toBe(false);
    expect(sb.fs.get(join(ws, "b.txt"))?.toString()).toBe("created on VM");
  });

  test("a fence lost before deletion reconciliation prevents every sandbox removal", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-delete-fence-"));
    await writeFile(join(ws, "a.txt"), "base");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await unlink(join(ws, "a.txt"));
    const originalRemoveFile = sb.removeFile.bind(sb);
    let removalFenceChecked = false;
    let removalCalls = 0;
    sb.removeFile = async (path) => {
      removalCalls++;
      await originalRemoveFile(path);
    };

    await expect(
      pushWorkspaceToSandbox(sb, ws, {
        incremental: true,
        assertSandboxWriteAllowed: () => {
          if (new Error().stack?.includes("removeSandboxFiles")) {
            removalFenceChecked = true;
            throw new Error("project fence lost");
          }
        },
      }),
    ).rejects.toThrow("project fence lost");
    expect(removalFenceChecked).toBe(true);
    expect(removalCalls).toBe(0);
    expect(sb.fs.has(join(ws, "a.txt"))).toBe(true);
  });

  test("warm push withholds deletion when a provenance parent became a regular file and still lands other edits", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-probe-parent-file-"));
    await mkdir(join(ws, "dir"));
    await writeFile(join(ws, "dir", "a.txt"), "keep on VM");
    await writeFile(join(ws, "other.txt"), "before");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await rm(join(ws, "dir"), { recursive: true });
    await writeFile(join(ws, "dir"), "replacement file");
    await writeFile(join(ws, "other.txt"), "after");

    const pushed = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(pushed.failedPaths).toEqual([]);
    expect(pushed.skipped.deletion_probe_withheld).toBe(1);
    expect(sb.fs.get(join(ws, "dir", "a.txt"))?.toString()).toBe("keep on VM");
    expect(sb.fs.get(join(ws, "other.txt"))?.toString()).toBe("after");
  });

  test("warm push withholds deletion when a provenance parent became a symlink", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-probe-parent-symlink-"));
    await mkdir(join(ws, "dir"));
    await writeFile(join(ws, "dir", "a.txt"), "keep on VM");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await rm(join(ws, "dir"), { recursive: true });
    await mkdir(join(ws, "target"));
    await symlink("target", join(ws, "dir"));

    const pushed = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(pushed.completion).toBe("incomplete");
    expect(pushed.incompleteRoot).toBeUndefined();
    expect(pushed.failedPaths).toEqual([{ root: "project", path: "dir", reason: "read_failed" }]);
    expect(pushed.skipped.read_failed).toBe(1);
    expect(pushed.skipped.deletion_probe_withheld).toBe(1);
    expect(sb.fs.get(join(ws, "dir", "a.txt"))?.toString()).toBe("keep on VM");
  });

  test("warm chat-context push withholds deletion when a provenance leaf became a directory", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-probe-directory-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "state.json"), "keep on VM");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot });
    await rm(join(chatContextRoot, "state.json"));
    await mkdir(join(chatContextRoot, "state.json"));

    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot, incremental: true });

    expect(pushed.failedPaths).toEqual([]);
    expect(pushed.skipped.deletion_probe_withheld).toBe(1);
    expect(sb.fs.get(join(chatContextRoot, "state.json"))?.toString()).toBe("keep on VM");
  });

  test("push throws when its project root cannot be opened", async () => {
    const missing = await mkdtemp(join(tmpdir(), "bridge-missing-push-root-"));
    await rm(missing, { recursive: true });

    await expect(pushWorkspaceToSandbox(makeMemSandbox(), missing)).rejects.toThrow();
  });

  test("the provenance owner withholds every deletion when the host project root is missing", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-missing-host-root-"));
    const sandboxRoot = "/sandbox/project";
    const sandboxPath = join(sandboxRoot, "keep.txt");
    const sb = makeMemSandbox({ [sandboxPath]: "host" });
    const provenance: ParsedWorkspacePushProvenance = {
      name: sb.name,
      runtimeSessionId: "mem-session",
      project: new Map([["keep.txt", sha256Hex("host")]]),
      chatContext: new Map(),
    };
    const failures: object[] = [];
    await rm(ws, { recursive: true, force: true });

    const deleted = await removeHostDeletedProvenanceFiles({
      sb,
      provenance,
      roots: [{ root: "project", hostRoot: ws, sandboxRoot }],
      ignoreRules: NO_WORKSPACE_IGNORE_RULES,
      onFailure: (failure) => failures.push(failure),
    });

    expect(deleted).toEqual([]);
    expect(failures).toEqual([{ root: "project", path: "", reason: "probe_failed" }]);
    expect(sb.fs.get(sandboxPath)?.toString()).toBe("host");
  });

  test("the provenance owner keeps a newly ignored path on the VM", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-new-ignore-"));
    const sandboxRoot = "/sandbox/project";
    const sandboxPath = join(sandboxRoot, "keep.txt");
    const sb = makeMemSandbox({ [sandboxPath]: "host" });
    const provenance: ParsedWorkspacePushProvenance = {
      name: sb.name,
      runtimeSessionId: "mem-session",
      project: new Map([["keep.txt", sha256Hex("host")]]),
      chatContext: new Map(),
    };

    const deleted = await removeHostDeletedProvenanceFiles({
      sb,
      provenance,
      roots: [{ root: "project", hostRoot: ws, sandboxRoot }],
      ignoreRules: compileWorkspaceIgnoreEntries(["keep.txt"], []).rules,
      onFailure: () => {
        throw new Error("ignored paths must not be probed or removed");
      },
    });

    expect(deleted).toEqual([]);
    expect(sb.fs.get(sandboxPath)?.toString()).toBe("host");
  });

  test("the provenance owner warns when both sides changed", async () => {
    const sandboxPath = "/sandbox/project/brief.md";
    const sb = makeMemSandbox({ [sandboxPath]: "VM edit" });
    const provenance: ParsedWorkspacePushProvenance = {
      name: sb.name,
      runtimeSessionId: "mem-session",
      project: new Map([["brief.md", sha256Hex("pulled")]]),
      chatContext: new Map(),
    };
    // The CI suite lanes run at LOG_LEVEL=error; the assertion is on a warn line.
    const restoreLogLevel = overrideLogLevelForTest("warn");
    const logs = captureStructuredLogs();
    try {
      await detectBothSidesChanged({
        sb,
        provenance,
        root: "project",
        path: "brief.md",
        sandboxPath,
        content: Buffer.from("host edit"),
      });
    } finally {
      logs.restore();
      restoreLogLevel();
    }

    expect(logs.lines).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "both sides changed; host bytes win",
        path: "brief.md",
      }),
    );
  });

  test("warm push warns about both-side changes before writing the host winner", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-push-both-changed-"));
    await writeFile(join(ws, "brief.md"), "base");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, "brief.md"), "host edit");
    sb.fs.set(join(ws, "brief.md"), Buffer.from("VM edit"));
    const writeFileReal = sb.writeFile.bind(sb);
    // The CI suite lanes run at LOG_LEVEL=error; the assertion is on a warn line.
    const restoreLogLevel = overrideLogLevelForTest("warn");
    const logs = captureStructuredLogs();
    let warnedBeforeWrite = false;
    sb.writeFile = async (path, content, mode) => {
      if (path.endsWith("brief.md")) {
        warnedBeforeWrite = logs.lines.some((line) => line.msg === "both sides changed; host bytes win");
      }
      await writeFileReal(path, content, mode);
    };
    try {
      await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    } finally {
      logs.restore();
      restoreLogLevel();
    }

    expect(warnedBeforeWrite).toBe(true);
    expect(sb.fs.get(join(ws, "brief.md"))?.toString()).toBe("host edit");
  });

  test("the provenance owner does not warn when only the host changed", async () => {
    const sandboxPath = "/sandbox/project/brief.md";
    const sb = makeMemSandbox({ [sandboxPath]: "pulled" });
    const provenance: ParsedWorkspacePushProvenance = {
      name: sb.name,
      runtimeSessionId: "mem-session",
      project: new Map([["brief.md", sha256Hex("pulled")]]),
      chatContext: new Map(),
    };
    const logs = captureStructuredLogs();
    try {
      await detectBothSidesChanged({
        sb,
        provenance,
        root: "project",
        path: "brief.md",
        sandboxPath,
        content: Buffer.from("host edit"),
      });
    } finally {
      logs.restore();
    }

    expect(logs.lines.some((line) => line.msg === "both sides changed; host bytes win")).toBe(false);
  });

  test("warm incremental push skips both-changed detection for files larger than one RPC chunk", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-large-conflict-"));
    const large = Buffer.alloc(MAX_SANDBOX_WRITE_BATCH_BYTES + 1, 1);
    await writeFile(join(ws, "large.bin"), large);
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, "large.bin"), Buffer.alloc(large.byteLength, 2));
    sb.fs.set(join(ws, "large.bin"), Buffer.alloc(large.byteLength, 3));
    const restoreLogLevel = overrideLogLevelForTest("debug");
    const logs = captureStructuredLogs();
    try {
      await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    } finally {
      logs.restore();
      restoreLogLevel();
    }

    expect(logs.lines).toContainEqual(
      expect.objectContaining({
        level: "debug",
        msg: "both-sides change check skipped for size",
        path: "large.bin",
      }),
    );
    expect(logs.lines.some((line) => line.msg === "both sides changed; host bytes win")).toBe(false);
  });

  test("failed incremental transfers are not marked current and retry on the next push", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-retry-"));
    await writeFile(join(ws, "brief.md"), "before");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, "brief.md"), "after");
    const writeFileReal = sb.writeFile.bind(sb);
    sb.writeFile = async () => {
      throw new Error("transport failed");
    };

    const failed = await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    sb.writeFile = writeFileReal;
    const retry = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(failed.failedPaths).toEqual([{ root: "project", path: "brief.md", reason: "transfer_failed" }]);
    expect(retry.count).toBe(1);
    expect(retry.skipped.digest_match).toBeUndefined();
    expect(sb.fs.get(join(ws, "brief.md"))?.toString()).toBe("after");
  });

  test("digest matches bypass aggregate transfer accounting while changed files still observe it", () => {
    const content = Buffer.from("unchanged");
    const digest = createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(content).digest("hex");
    const trustedProvenance = new Map([["brief.md", digest]]);

    expect(
      classifyWorkspacePushFile({
        path: "brief.md",
        content,
        trustedProvenance,
        acceptedCount: MAX_BRIDGE_FILES,
        acceptedBytes: MAX_BRIDGE_TOTAL_BYTES,
      }),
    ).toBe("digest_match");
    expect(
      classifyWorkspacePushFile({
        path: "changed.md",
        content,
        trustedProvenance,
        acceptedCount: MAX_BRIDGE_FILES,
        acceptedBytes: 0,
      }),
    ).toBe("file_count_cap");
  });

  test("missing or malformed provenance fails open to a full transfer", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-malformed-"));
    await writeFile(join(ws, "brief.md"), "durable");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await writeFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE), `{"version":1,"files":"broken"}`);

    const malformed = await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    const missing = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(malformed.count).toBe(1);
    expect(missing.count).toBe(1);
    expect(malformed.skipped.digest_match).toBeUndefined();
  });

  test("a project-owned .somic file follows ordinary incremental digest provenance", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-gate-"));
    await writeFile(join(ws, "brief.md"), "unchanged");
    await mkdir(join(ws, ".somic"), { recursive: true });
    await writeFile(join(ws, WORKSPACE_APPS_FILE), `{"apps":["video-studio"]}`);
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    sb.fs.set(join(ws, WORKSPACE_APPS_FILE), Buffer.from(`{"apps":["tampered"]}`));

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(0);
    expect(incremental.skipped.digest_match).toBe(2);
    expect(sb.fs.get(join(ws, WORKSPACE_APPS_FILE))?.toString()).toBe(`{"apps":["tampered"]}`);
  });

  test("provenance contract pins path, schema version, digest algorithm, and strict boundary parsing", () => {
    expect(WORKSPACE_PUSH_PROVENANCE_FILE).toBe(".somic/workspace-push-provenance.json");
    expect(WORKSPACE_PUSH_PROVENANCE_VERSION).toBe(3);
    expect(WORKSPACE_PUSH_DIGEST_ALGORITHM).toBe("sha256");
    expect(WORKSPACE_PUSH_PROVENANCE_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(
      parseWorkspacePushProvenance(
        `{"version":3,"digestAlgorithm":"sha256","name":"mem","runtimeSessionId":"mem-session","roots":[{"kind":"project","files":[{"path":"brief.md","digest":"${"a".repeat(64)}"}]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toEqual({
      name: "mem",
      runtimeSessionId: "mem-session",
      project: new Map([["brief.md", "a".repeat(64)]]),
      chatContext: new Map(),
    });
    expect(
      parseWorkspacePushProvenance(
        `{"version":3,"digestAlgorithm":"sha256","name":"mem","runtimeSessionId":"mem-session","roots":[{"kind":"project","files":[{"path":"../escape","digest":"${"a".repeat(64)}"}]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toBeNull();
    expect(
      parseWorkspacePushProvenance(
        `{"version":3,"digestAlgorithm":"sha256","name":"mem","runtimeSessionId":"mem-session","roots":[{"kind":"project","files":[{"path":"nested/./file","digest":"${"a".repeat(64)}"}]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toBeNull();
    expect(
      parseWorkspacePushProvenance(
        JSON.stringify({
          version: 3,
          digestAlgorithm: "sha256",
          name: "mem",
          runtimeSessionId: "mem-session",
          roots: [
            {
              kind: "project",
              files: Array.from({ length: MAX_BRIDGE_FILES + 1 }, (_, index) => ({
                path: `f${String(index).padStart(4, "0")}.txt`,
                digest: "a".repeat(64),
              })),
            },
            { kind: "chat_context", files: [] },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parseWorkspacePushProvenance(
        `{"version":2,"digestAlgorithm":"sha256","roots":[{"kind":"project","files":[]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toBeNull();
    expect(
      parseWorkspacePushProvenance(
        `{"version":3,"digestAlgorithm":"sha256","name":"","runtimeSessionId":"mem-session","roots":[{"kind":"project","files":[]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toBeNull();
    expect(
      parseWorkspacePushProvenance(
        `{"version":3,"digestAlgorithm":"sha256","name":"mem","runtimeSessionId":"","roots":[{"kind":"project","files":[]},{"kind":"chat_context","files":[]}]}`,
      ),
    ).toBeNull();
    expect(parseWorkspacePushProvenance("{not json")).toBeNull();
  });

  test("oversized provenance fails open without parsing hostile metadata", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-digest-oversized-manifest-"));
    await writeFile(join(ws, "brief.md"), "durable");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    await truncate(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE), WORKSPACE_PUSH_PROVENANCE_MAX_BYTES + 1);

    const incremental = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(incremental.count).toBe(1);
    expect(incremental.skipped.digest_match).toBeUndefined();
  });
});

describe("writeSandboxFilesInBatches", () => {
  test("uses batch writes chunked by cumulative bytes", async () => {
    const calls: string[][] = [];
    const sb = makeMemSandbox();
    sb.writeFiles = async (files) => {
      calls.push(files.map((f) => f.path));
      for (const file of files) await sb.writeFile(file.path, file.content, file.mode);
    };

    const result = await writeSandboxFilesInBatches(
      sb,
      [
        { path: "/w/a.txt", content: Buffer.alloc(MAX_SANDBOX_WRITE_BATCH_BYTES / 2) },
        { path: "/w/b.txt", content: Buffer.alloc(MAX_SANDBOX_WRITE_BATCH_BYTES / 2) },
        { path: "/w/c.txt", content: Buffer.alloc(1) },
      ],
      {},
    );

    expect(calls).toEqual([["/w/a.txt", "/w/b.txt"], ["/w/c.txt"]]);
    expect(result.count).toBe(3);
    expect(result.bytes).toBe(MAX_SANDBOX_WRITE_BATCH_BYTES + 1);
  });

  test("falls back per file when a batch write fails", async () => {
    const sb = makeMemSandbox();
    let batchCalls = 0;
    sb.writeFiles = async () => {
      batchCalls++;
      throw new Error("batch failed");
    };
    const originalWrite = sb.writeFile.bind(sb);
    sb.writeFile = async (path, content, mode) => {
      if (path.endsWith("bad.txt")) throw new Error("single failed");
      await originalWrite(path, content, mode);
    };
    const skipped: Record<string, number> = {};

    const result = await writeSandboxFilesInBatches(
      sb,
      [
        { path: "/w/good.txt", content: Buffer.from("ok") },
        { path: "/w/bad.txt", content: Buffer.from("no") },
      ],
      skipped,
    );

    expect(batchCalls).toBe(1);
    expect(sb.fs.get("/w/good.txt")?.toString()).toBe("ok");
    expect(sb.fs.has("/w/bad.txt")).toBe(false);
    expect(result.count).toBe(1);
    expect(result.bytes).toBe(2);
    expect(skipped.transfer_failed).toBe(1);
  });
});

describe("sandbox bridge directory fan-out", () => {
  /** Record every remote directory create and file write in the order they were issued. */
  function makeOrderRecordingSandbox() {
    const operations: { kind: "mkdir" | "write"; path: string }[] = [];
    const sb = makeMemSandbox();
    const mkdirCounts = new Map<string, number>();
    sb.mkdir = async (path) => {
      operations.push({ kind: "mkdir", path });
      mkdirCounts.set(path, (mkdirCounts.get(path) ?? 0) + 1);
    };
    sb.writeFile = async (path) => {
      operations.push({ kind: "write", path });
    };
    sb.writeFiles = async (files) => {
      for (const file of files) operations.push({ kind: "write", path: file.path });
    };
    return { sb, operations, mkdirCounts };
  }

  test("restore creates every ancestor directory before writing any file beneath it", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-mkdir-order-");
    await mkdir(join(ws, "a", "b", "c"), { recursive: true });
    await mkdir(join(ws, "a", "d"), { recursive: true });
    await writeFile(join(ws, "a", "b", "c", "deep.txt"), "deep");
    await writeFile(join(ws, "a", "d", "sibling.txt"), "sibling");
    await writeFile(join(ws, "top.txt"), "top");
    const { sb, operations } = makeOrderRecordingSandbox();

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("completed");
      const nestedWrites = operations
        .map((operation, index) => ({ ...operation, index }))
        .filter((operation) => operation.kind === "write" && dirname(operation.path) !== ws);
      expect(nestedWrites.map((write) => basename(write.path)).sort()).toEqual(["deep.txt", "sibling.txt"]);
      for (const write of nestedWrites) {
        // The parent must already have been created — the invariant is that a
        // parent exists before its children, not that it is never re-created.
        const parentCreated = operations.findIndex(
          (candidate, index) =>
            candidate.kind === "mkdir" && candidate.path === dirname(write.path) && index < write.index,
        );
        expect(parentCreated).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("push creates every project directory before the first project file write", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-push-mkdir-order-");
    await mkdir(join(ws, "nested", "inner"), { recursive: true });
    await writeFile(join(ws, "nested", "inner", "leaf.txt"), "leaf");
    const { sb, operations } = makeOrderRecordingSandbox();

    try {
      const result = await pushWorkspaceToSandbox(sb, ws);

      expect(result.completion).toBe("completed");
      const leafWrite = operations.findIndex((operation) => operation.path.endsWith("/nested/inner/leaf.txt"));
      const innerMkdir = operations.findIndex(
        (operation) => operation.kind === "mkdir" && operation.path.endsWith("/nested/inner"),
      );
      expect(innerMkdir).toBeGreaterThanOrEqual(0);
      expect(innerMkdir).toBeLessThan(leafWrite);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
  });

  test("a staged restore creates each directory once instead of re-running the fan-out per stage", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-restore-mkdir-dedup-");
    const nested = join(ws, "assets", "bulk");
    await mkdir(nested, { recursive: true });
    // Sparse files push the restore past the per-stage budget, so the same tree
    // is traversed again on stage 2 while staying cheap to create.
    const stageFileBytes = 45 * 1024 * 1024;
    const files = Array.from({ length: 7 }, (_, index) => join(nested, `large-${index}.bin`));
    await Promise.all(
      files.map(async (path) => {
        await writeFile(path, "");
        await truncate(path, stageFileBytes);
      }),
    );
    const { sb, mkdirCounts } = makeOrderRecordingSandbox();

    try {
      const result = await restorePersistentWorkspaceToSandbox(sb, ws, { limitsForTestOnly: TEST_BRIDGE_LIMITS });

      expect(result.completion).toBe("completed");
      expect(result.bytes).toBeGreaterThan(TEST_BRIDGE_STAGE_BYTES);
      // Proof the restore really staged more than once.
      expect(result.skipped.total_cap).toBeGreaterThan(0);
      expect(mkdirCounts.get(join(ws, "assets"))).toBe(1);
      expect(mkdirCounts.get(join(ws, "assets", "bulk"))).toBe(1);
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
    }
    // 120s, not 15s: 7 × 45MB staged restore, measured at 15.9s against this
    // budget on a shared CI runner. The budget covers slow I/O; a real hang
    // still fails.
  }, 120_000);
});

describe("pullWorkspaceFromSandbox", () => {
  test("saves over a sibling chat's edit: the later save wins", async () => {
    // End-to-end through the bridge's OWN guard wiring, not a hand-built
    // `writeFile` closure: the turn pushes its base copy, the agent edits it in
    // the sandbox, and a sibling chat rewrites the same host file while the
    // turn runs. The later save wins.
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-pull-edit-"));
    await writeFile(join(ws, "index.html"), "pushed by this turn");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    expect(pushed.deletionBaseline?.project.selectionComplete).toBe(true);

    sb.fs.set(join(ws, "index.html"), Buffer.from("agent edit built on the pushed copy"));
    await writeFile(join(ws, "index.html"), "the sibling chat's version");

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, "index.html"), "utf-8")).toBe("agent edit built on the pushed copy");
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    expect(pulled.changedPaths).toEqual(["index.html"]);
    expect(pulled.failedPaths).toEqual([]);
    expect(pulled.skipped.transfer_failed).toBeUndefined();
    await rm(ws, { recursive: true, force: true });
  });

  test("keeps a sibling chat's edit to a file this turn never touched, without a notice", async () => {
    // The agent edits other.txt only. The sandbox still holds the pushed copy
    // of index.html, so the pull re-sends it; that is not an edit of this
    // turn's, so there is nothing to refuse and nothing to tell the user.
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-untouched-edit-"));
    await writeFile(join(ws, "index.html"), "pushed by this turn");
    await writeFile(join(ws, "other.txt"), "pushed other");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.fs.set(join(ws, "other.txt"), Buffer.from("agent edit"));
    await writeFile(join(ws, "index.html"), "the sibling chat's version");

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, "index.html"), "utf-8")).toBe("the sibling chat's version");
    expect(await readFile(join(ws, "other.txt"), "utf-8")).toBe("agent edit");
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    expect(pulled.failedPaths).toEqual([]);
    await rm(ws, { recursive: true, force: true });
  });

  test("keeps a sibling chat's deletion of a file this turn never touched, without a notice", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-untouched-delete-"));
    await writeFile(join(ws, "index.html"), "pushed by this turn");
    await writeFile(join(ws, "other.txt"), "pushed other");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.fs.set(join(ws, "other.txt"), Buffer.from("agent edit"));
    await rm(join(ws, "index.html"));

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(existsSync(join(ws, "index.html"))).toBe(false);
    expect(await readFile(join(ws, "other.txt"), "utf-8")).toBe("agent edit");
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    expect(pulled.failedPaths).toEqual([]);
    await rm(ws, { recursive: true, force: true });
  });

  test("saves over a file a sibling chat created after this turn pushed", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-pull-create-"));
    await writeFile(join(ws, "kept.txt"), "unrelated");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    expect(pushed.deletionBaseline?.project.selectionComplete).toBe(true);
    // Both the agent and a sibling chat create the same brand-new path. The
    // push baseline has no digest for it, and only a complete enumeration makes
    // that absence mean "it did not exist when we pushed".
    sb.fs.set(join(ws, "new.txt"), Buffer.from("the agent's new file"));
    await writeFile(join(ws, "new.txt"), "the sibling chat's new file");

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, "new.txt"), "utf-8")).toBe("the agent's new file");
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    await rm(ws, { recursive: true, force: true });
  });

  test("saves cleanly when a sibling changed a file to exactly the bytes this chat saves", async () => {
    // Both chats made the same edit: the save replaces nothing anyone would miss.
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-same-bytes-"));
    await writeFile(join(ws, "index.html"), "pushed by this turn");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.fs.set(join(ws, "index.html"), Buffer.from("<h1>Spring menu is here</h1>"));
    await writeFile(join(ws, "index.html"), "<h1>Spring menu is here</h1>");

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, "index.html"), "utf-8")).toBe("<h1>Spring menu is here</h1>");
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    expect(pulled.failedPaths).toEqual([]);
    await rm(ws, { recursive: true, force: true });
  });

  test("names a file a sibling created inside the snapshot-to-write window", async () => {
    // The guard judges against the host snapshot the pull takes before asking
    // the sandbox for an archive, so a sibling create that lands AFTER it is
    // invisible: no push digest, no prior host copy, so the write is allowed.
    // The kernel settles it — the exclusive create loses and writes nothing.
    // The sibling's bytes were always safe; what used to be lost is the
    // attribution, and with it the turn's unrelated host-side deletions.
    const ws = await mkdtemp(join(tmpdir(), "bridge-stale-base-pull-race-"));
    await writeFile(join(ws, "kept.txt"), "unrelated");
    await writeFile(join(ws, "stale.txt"), "the agent will delete this");
    const sb = makeMemSandbox();

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    // The agent creates one file and deletes another.
    sb.fs.set(join(ws, "race.txt"), Buffer.from("the agent's new file"));
    sb.fs.delete(join(ws, "stale.txt"));

    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      // Runs after the host snapshot and before any write: exactly the window.
      if (cmd === "bash" && args[8] === "task_project")
        await writeFile(join(ws, "race.txt"), "the sibling got here first");
      return runCommandReal(cmd, args, opts);
    };

    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(await readFile(join(ws, "race.txt"), "utf-8")).toBe("the sibling got here first");
    expect(pulled.staleBaseConflictPaths).toEqual(["race.txt"]);
    // Not a transport fault, so the agent's unrelated deletion still lands.
    expect(pulled.failedPaths).toEqual([]);
    expect(pulled.skipped.transfer_failed).toBeUndefined();
    expect(pulled.deletedPaths).toEqual(["stale.txt"]);
    await rm(ws, { recursive: true, force: true });
  });

  test("durably applies a valid active context when the project archive fails best-effort", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-project-archive-failure-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "before");
    await writeFile(join(ws, "project.txt"), "durable project");
    await writeFile(join(ws, "host-only.txt"), "must not delete");
    const sb = makeMemSandbox({
      [join(chatContextRoot, "session.jsonl")]: "after",
      [join(ws, "project.txt")]: "sandbox project",
    });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      if (cmd === "bash" && args[8] === "project") {
        throw new Error("project archive unavailable");
      }
      return runCommandReal(cmd, args, opts);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot });

    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf-8")).toBe("after");
    expect(await readFile(join(ws, "project.txt"), "utf-8")).toBe("durable project");
    expect(await readFile(join(ws, "host-only.txt"), "utf-8")).toBe("must not delete");
    expect(result.count).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.changedPaths).toEqual([]);
    expect(result.deletedPaths).toEqual([]);
    expect(result.skipped.enumerate_failed).toBe(1);
    expect(result.completion).toBe("incomplete");
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
    });

    const nextPush = await pushWorkspaceToSandbox(sb, ws, { incremental: true, chatContextRoot });
    expect(nextPush.skipped.digest_match).toBeUndefined();
    expect(sb.fs.get(join(ws, "project.txt"))?.toString()).toBe("durable project");
  });

  test("keeps an active-context manifest read rejection fail-closed", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-manifest-read-rejected-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "durable");
    const sb = makeMemSandbox({ [join(chatContextRoot, "session.jsonl")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    sb.readFile = async (path) => {
      if (path.startsWith("/tmp/.somic-pull-") && path.endsWith(".manifest")) {
        throw new Error("context manifest backend read failed");
      }
      return readFileReal(path);
    };

    await expect(pullWorkspaceFromSandbox(sb, ws, { chatContextRoot })).rejects.toBeInstanceOf(
      WorkspaceBridgeContextIncompleteError,
    );
    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf-8")).toBe("durable");
  });

  test("rejects over-long context tar paths before host writes and leaves the next push healthy", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-depth-pull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "durable");
    const sb = makeMemSandbox({ [join(ws, "project.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      if (args[8] !== "chat_context") return result;
      const archivePath = args[5];
      const manifestPath = args[7];
      if (!archivePath || !manifestPath) throw new Error("missing pull path");
      const tooLongPath = `${Array.from({ length: 18 }, (_, index) => `${index}`.padStart(200, "d")).join("/")}/session.jsonl`;
      const archive = Buffer.from(await new Bun.Archive({ [tooLongPath]: Buffer.from("deep") }).bytes());
      const manifest = Buffer.from(`${tooLongPath}\0`);
      sb.fs.set(join(chatContextRoot, archivePath), archive);
      sb.fs.set(join(chatContextRoot, manifestPath), manifest);
      return {
        ...result,
        stdout: JSON.stringify({
          ...JSON.parse(result.stdout),
          archivePath,
          archiveBytes: archive.byteLength,
          manifestPath,
          manifestBytes: manifest.byteLength,
          manifestCount: 1,
          selectedCount: 1,
          selectedBytes: 4,
        }),
      };
    };

    await expect(pullWorkspaceFromSandbox(sb, ws, { chatContextRoot })).rejects.toThrow(
      "active chat context pull is incomplete",
    );
    await expect(readFile(join(ws, "project.txt"))).rejects.toThrow();
    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf-8")).toBe("durable");

    sb.runCommand = runCommandReal;
    const nextPush = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    expect(nextPush.failedPaths).toEqual([]);
  });

  test("does not misclassify an unavailable context archive as an observed partial sandbox selection", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-archive-unavailable-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "durable");
    const sb = makeMemSandbox();
    sb.runCommand = async () => ({ exitCode: 1, stdout: "", stderr: "sandbox session unavailable" });

    let failure: unknown;
    try {
      await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorkspaceBridgeContextIncompleteError);
    expect((failure as WorkspaceBridgeContextIncompleteError).diagnosis).toMatchObject({
      direction: "pull",
      phase: "unclassified",
      reason: "unclassified",
    });
  });

  test("keeps an observed incomplete context archive classified with its selected counts", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-archive-partial-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "durable");
    const sb = makeMemSandbox({ [join(chatContextRoot, "session.jsonl")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      if (args[8] !== "chat_context") return result;
      return {
        ...result,
        stdout: JSON.stringify({
          ...JSON.parse(result.stdout),
          selectionComplete: false,
          fileCountCap: 1,
        }),
      };
    };

    let failure: unknown;
    try {
      await pullWorkspaceFromSandbox(sb, ws, { chatContextRoot });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorkspaceBridgeContextIncompleteError);
    expect((failure as WorkspaceBridgeContextIncompleteError).diagnosis).toMatchObject({
      direction: "pull",
      phase: "sandbox_context_archive",
      reason: "sandbox_selection_incomplete",
      counts: { selectedFiles: 1, selectedBytes: 7 },
    });
  });

  test("keeps project enumeration and deletion bound to the retained root across a parent symlink swap", async () => {
    const parent = await mkdtemp(join(tmpdir(), "bridge-project-root-swap-"));
    const ws = join(parent, "workspace");
    const moved = join(parent, "workspace-retained");
    const outside = await mkdtemp(join(tmpdir(), "bridge-project-root-swap-outside-"));
    await mkdir(ws);
    await writeFile(join(ws, "gone.txt"), "original");
    await writeFile(join(outside, "gone.txt"), "outside");
    const sb = makeMemSandbox({ [join(ws, "keep.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let swapped = false;
    sb.readFile = async (path) => {
      if (!swapped && path.endsWith(".tar")) {
        swapped = true;
        await rename(ws, moved);
        await symlink(outside, ws);
      }
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "gone.txt": "original" }),
    });

    expect(await readFile(join(outside, "gone.txt"), "utf-8")).toBe("outside");
    await expect(access(join(outside, ".somic", "workspace-push-provenance.json"))).rejects.toThrow();
    await expect(readFile(join(moved, "gone.txt"))).rejects.toThrow();
    expect(await readFile(join(moved, "keep.txt"), "utf-8")).toBe("sandbox");
    expect(result.deletedPaths).toEqual(["gone.txt"]);
  });

  test("does not delete a concurrent replacement in the active context", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-delete-race-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "keep.jsonl"), "keep");
    await writeFile(join(chatContextRoot, "gone.jsonl"), "snapshot");
    const sb = makeMemSandbox({
      [join(ws, "project.txt")]: "project",
      [join(chatContextRoot, "keep.jsonl")]: "keep",
    });
    const readFileReal = sb.readFile.bind(sb);
    let replaced = false;
    sb.readFile = async (path) => {
      if (!replaced && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        replaced = true;
        await writeFile(join(chatContextRoot, "gone.jsonl"), "concurrent replacement");
      }
      return readFileReal(path);
    };

    await expect(
      pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        pushDeletionBaseline: makeDeletionBaseline({}, { "gone.jsonl": "snapshot", "keep.jsonl": "keep" }),
      }),
    ).rejects.toThrow("active chat context pull is incomplete");

    expect(await readFile(join(chatContextRoot, "gone.jsonl"), "utf-8")).toBe("concurrent replacement");
  });

  test("does not overwrite a concurrent project update after the host snapshot", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-project-update-race-");
    await writeFile(join(ws, "shared.txt"), "snapshot");
    const sb = makeMemSandbox({ [join(ws, "shared.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let replaced = false;
    sb.readFile = async (path) => {
      if (!replaced && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        replaced = true;
        await writeFile(join(ws, "shared.txt"), "concurrent update");
      }
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect(await readFile(join(ws, "shared.txt"), "utf-8")).toBe("concurrent update");
    expect(result.completion).toBe("incomplete");
    expect(result.failedPaths).toEqual([{ root: "project", path: "shared.txt", reason: "transfer_failed" }]);
    expect(result.skipped.transfer_failed).toBe(1);
  });

  test("does not delete another project file after a project write fails", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-project-write-failure-delete-"));
    await writeFile(join(ws, "failed-write.txt"), "snapshot");
    await writeFile(join(ws, "deletion-candidate.txt"), "must remain");
    const sb = makeMemSandbox({ [join(ws, "failed-write.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let replaced = false;
    sb.readFile = async (path) => {
      if (!replaced && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        replaced = true;
        await writeFile(join(ws, "failed-write.txt"), "concurrent update");
      }
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        "deletion-candidate.txt": "must remain",
        "failed-write.txt": "snapshot",
      }),
    });

    expect(await readFile(join(ws, "failed-write.txt"), "utf-8")).toBe("concurrent update");
    expect(await readFile(join(ws, "deletion-candidate.txt"), "utf-8")).toBe("must remain");
    expect(result.completion).toBe("incomplete");
    expect(result.deleted).toBe(0);
    expect(result.deletedPaths).toEqual([]);
    expect(result.failedPaths).toEqual([{ root: "project", path: "failed-write.txt", reason: "transfer_failed" }]);
  });

  test("does not overwrite a concurrent project create after an absent host snapshot", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-project-create-race-");
    const sb = makeMemSandbox({ [join(ws, "created.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let created = false;
    sb.readFile = async (path) => {
      if (!created && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        created = true;
        await writeFile(join(ws, "created.txt"), "concurrent create");
      }
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect(await readFile(join(ws, "created.txt"), "utf-8")).toBe("concurrent create");
    expect(result.failedPaths).toEqual([{ root: "project", path: "created.txt", reason: "transfer_failed" }]);
    expect(result.skipped.transfer_failed).toBe(1);
  });

  test("fails closed without overwriting a concurrent context update after the host snapshot", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-update-race-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "snapshot");
    const sb = makeMemSandbox({ [join(chatContextRoot, "session.jsonl")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let replaced = false;
    sb.readFile = async (path) => {
      if (!replaced && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        replaced = true;
        await writeFile(join(chatContextRoot, "session.jsonl"), "concurrent update");
      }
      return readFileReal(path);
    };

    await expect(pullWorkspaceFromSandbox(sb, ws, { chatContextRoot })).rejects.toThrow(
      "active chat context pull is incomplete",
    );
    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf-8")).toBe("concurrent update");
  });

  test("fails closed without overwriting a concurrent context create after an absent host snapshot", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-create-race-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sb = makeMemSandbox({ [join(chatContextRoot, "session.jsonl")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let created = false;
    sb.readFile = async (path) => {
      if (!created && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        created = true;
        await writeFile(join(chatContextRoot, "session.jsonl"), "concurrent create");
      }
      return readFileReal(path);
    };

    await expect(pullWorkspaceFromSandbox(sb, ws, { chatContextRoot })).rejects.toThrow(
      "active chat context pull is incomplete",
    );
    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf-8")).toBe("concurrent create");
  });

  test("fails closed when the visible context root is swapped before commit", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-root-swap-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const retained = `${chatContextRoot}-retained`;
    const outside = await mkdtemp(join(tmpdir(), "bridge-context-root-swap-outside-"));
    const sb = makeMemSandbox({ [join(chatContextRoot, "session.jsonl")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    let swapped = false;
    sb.readFile = async (path) => {
      if (!swapped && path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar")) {
        swapped = true;
        await rename(chatContextRoot, retained);
        await symlink(outside, chatContextRoot);
      }
      return readFileReal(path);
    };

    await expect(pullWorkspaceFromSandbox(sb, ws, { chatContextRoot })).rejects.toThrow(
      "active chat context pull is incomplete",
    );
    await expect(access(join(retained, "session.jsonl"))).rejects.toThrow();
    await expect(access(join(outside, "session.jsonl"))).rejects.toThrow();
  });

  test("one-path context-reserved progress is followed by one full project page", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-priority-pull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const seed: Record<string, string> = {};
    for (let index = 0; index < TEST_BRIDGE_MAX_FILES - 1; index++) {
      seed[join(chatContextRoot, `context-${String(index).padStart(4, "0")}.jsonl`)] = "";
    }
    for (let index = 0; index < TEST_BRIDGE_MAX_FILES + 1; index++) {
      seed[join(ws, `project-${String(index).padStart(4, "0")}.txt`)] = "";
    }
    const sb = makeMemSandbox(seed);
    const runCommand = sb.runCommand.bind(sb);
    const projectSelections: number[] = [];
    sb.runCommand = async (...args) => {
      const result = await runCommand(...args);
      if (args[0] === "bash" && args[1][8] === "project" && result.exitCode === 0) {
        projectSelections.push((JSON.parse(result.stdout) as { selectedCount: number }).selectedCount);
      }
      return result;
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      chatContextRoot,
      limitsForTestOnly: TEST_BRIDGE_LIMITS,
    });

    expect(await readFile(join(chatContextRoot, "context-0000.jsonl"), "utf-8")).toBe("");
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.file_count_cap).toBeUndefined();
    expect(projectSelections).toEqual([TEST_BRIDGE_MAX_FILES, 1]);
    // Context and project each receive a full first page; the second project
    // request carries only its own immutable remainder.
    expect(result.count).toBe(TEST_BRIDGE_MAX_FILES * 2);
    expect(await readFile(join(ws, `project-${String(TEST_BRIDGE_MAX_FILES).padStart(4, "0")}.txt`), "utf-8")).toBe("");
  }, 120_000);

  test("pulls durable OpenCode state through multiple immutable pages and cleans its plan", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-opencode-state-pull-pages-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = Array.from(
      { length: TEST_BRIDGE_MAX_FILES * 2 + 1 },
      (_, index) => `.opencode/xdg/state/entry-${String(index).padStart(4, "0")}.bin`,
    );
    const sb = makeMemSandbox(Object.fromEntries(paths.map((path) => [join(chatContextRoot, path), path])));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      allowHostDeletions: false,
      limitsForTestOnly: TEST_BRIDGE_LIMITS,
    });

    expect(
      await Promise.all(paths.map(async (path) => (await readFile(join(chatContextRoot, path), "utf8")) === path)),
    ).not.toContain(false);
    expect(result.count).toBe(paths.length);
    expect(result.skipped.file_count_cap).toBeUndefined();
    expect(result.skipped.total_cap).toBeUndefined();
    expect([...sb.fs.keys()].some((path) => path.endsWith(".pages"))).toBe(false);
  }, 120_000);

  test("a failed later context page commits no earlier provider-state bytes and cleans its plan", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-page-two-failure-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const paths = Array.from(
      { length: TEST_BRIDGE_MAX_FILES + 1 },
      (_, index) => `.opencode/xdg/state/entry-${String(index).padStart(4, "0")}.bin`,
    );
    const sb = makeMemSandbox(Object.fromEntries(paths.map((path) => [join(chatContextRoot, path), path])));
    const readFileReal = sb.readFile.bind(sb);
    let contextArchiveReads = 0;
    sb.readFile = async (path) => {
      if (path.startsWith("/tmp/.somic-pull-") && path.endsWith(".tar") && ++contextArchiveReads === 2) return null;
      return readFileReal(path);
    };

    await expect(
      pullWorkspaceFromSandbox(sb, ws, {
        chatContextRoot,
        allowHostDeletions: false,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      }),
    ).rejects.toThrow("active chat context pull is incomplete");

    expect(
      await access(join(chatContextRoot, paths[0] as string)).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect([...sb.fs.keys()].some((path) => path.endsWith(".pages"))).toBe(false);
  }, 120_000);

  test("rejects forged premature pagination completion before writing host bytes", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-premature-pagination-complete-"));
    const sb = makeMemSandbox({ [join(ws, "later.txt")]: "safe" });
    const runCommand = sb.runCommand.bind(sb);
    sb.runCommand = async (...args) => {
      const result = await runCommand(...args);
      if (args[0] !== "bash" || result.exitCode !== 0) return result;
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return {
        ...result,
        stdout: JSON.stringify({
          ...metadata,
          selectionComplete: true,
          fileCountCap: 0,
          paginationCount: 2,
          paginationIndex: 1,
        }),
      };
    };

    try {
      const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });
      expect(result.count).toBe(0);
      expect(result.skipped.archive_metadata_invalid).toBe(1);
      expect(await readFile(join(ws, "later.txt")).catch(() => null)).toBeNull();
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("fails closed when a hash-null first page proves that a later page is required", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pagination-hash-null-"));
    const seed = Object.fromEntries(
      Array.from({ length: TEST_BRIDGE_MAX_FILES + 1 }, (_, index) => [join(ws, `generated-${index}.txt`), ""]),
    );
    const sb = makeMemSandbox(seed);
    sb.hashingAvailable = false;

    try {
      const result = await pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: false,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });
      expect(result.count).toBe(0);
      expect(result.skipped.enumerate_failed).toBe(1);
      expect(await readFile(join(ws, "generated-0.txt")).catch(() => null)).toBeNull();
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("rejects a same-size mutation of a later immutable pagination entry", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pagination-later-mutation-"));
    const lastPath = `generated-${String(TEST_BRIDGE_MAX_FILES).padStart(5, "0")}.txt`;
    const seed = Object.fromEntries(
      Array.from({ length: TEST_BRIDGE_MAX_FILES + 1 }, (_, index) => [
        join(ws, `generated-${String(index).padStart(5, "0")}.txt`),
        "aaaa",
      ]),
    );
    const sb = makeMemSandbox(seed);
    const runCommand = sb.runCommand.bind(sb);
    let projectRound = 0;
    sb.runCommand = async (...args) => {
      const result = await runCommand(...args);
      if (args[0] === "bash" && args[1][8] === "task_project" && result.exitCode === 0) {
        projectRound++;
        if (projectRound === 1) sb.fs.set(join(ws, lastPath), Buffer.from("bbbb"));
      }
      return result;
    };

    try {
      const result = await pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: false,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });
      expect(projectRound).toBe(2);
      expect(result.count).toBe(TEST_BRIDGE_MAX_FILES);
      expect(result.skipped.file_count_cap).toBe(1);
      expect(result.skipped.archive_digest_mismatch).toBe(1);
      expect(await readFile(join(ws, lastPath)).catch(() => null)).toBeNull();
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 120_000);

  test("rejects a same-size retained later-page mutation when the broader manifest is partial", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pagination-partial-manifest-mutation-"));
    const firstPath = "generated-00000.txt";
    const retainedLaterPath = "generated-00001.txt";
    const sb = makeMemSandbox({
      [join(ws, firstPath)]: "aaaa",
      // The immutable retained entry still says `aaaa`; this later page now
      // carries different bytes of the same size.
      [join(ws, retainedLaterPath)]: "bbbb",
    });
    const pagination = createWorkspacePullPaginationState("/tmp");
    const retainedEntries = [
      { path: firstPath, size: 4, digest: sha256Hex("aaaa") },
      { path: retainedLaterPath, size: 4, digest: sha256Hex("aaaa") },
    ];
    const firstPageMetadata = parseWorkspacePullArchiveMetadata(
      JSON.stringify(
        v4PaginationMetadata({
          manifestComplete: false,
          manifestEntryCap: 1,
          paginationIdentity: pagination.identity,
          paginationOffset: 0,
          paginationNextOffset: 1,
        }),
      ),
    );
    if (!firstPageMetadata) throw new Error("expected valid retained partial-manifest metadata");
    pagination.offset = 1;
    pagination.index = 1;
    pagination.count = 2;
    pagination.manifestEntries = retainedEntries;
    pagination.plannedEntries = retainedEntries;
    pagination.metadata = firstPageMetadata;
    sb.fs.set(pagination.path, Buffer.from(JSON.stringify(retainedEntries.map((entry) => entry.path))));
    const skipped: Record<string, number> = {};

    try {
      const page = await pullSandboxRootPage({
        sandbox: sb,
        root: ws,
        scratchRoot: "/tmp",
        rootKind: "task_project",
        limits: { maxFiles: 1, maxBytes: MAX_BRIDGE_TOTAL_BYTES },
        skipped,
        baselineFiles: [],
        baselineComplete: false,
        pagination,
        pathIsAllowed: isWorkspacePullPathAllowed,
        parseManifest: parseWorkspacePullManifestEntries,
        parseArchive: (raw, _metadata, rootKind) => {
          const files = parseWorkspacePullTar(raw, rootKind);
          return files ? { ok: true, archive: { files, directories: [] } } : { ok: false, reason: "archive_invalid" };
        },
      });
      // A null page is the boundary before snapshot-bound host application;
      // project-file sync and publication never receive the mutated bytes.
      expect(page).toBeNull();
      expect(skipped).toEqual({ archive_digest_mismatch: 1 });
      expect(pagination.index).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("real archive convergence advances beyond the host content-snapshot cap without retaining prior rounds", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-real-multi-round-host-"));
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-real-multi-round-sandbox-"));
    const totalFiles = TEST_BRIDGE_MAX_FILES * 2 + 1;
    const paths = Array.from({ length: totalFiles }, (_, index) =>
      join(sandboxRoot, `generated-${String(index).padStart(5, "0")}.txt`),
    );
    for (let offset = 0; offset < paths.length; offset += 500) {
      await Promise.all(paths.slice(offset, offset + 500).map((path) => writeFile(path, "")));
    }
    const sb = makeLocalSandbox();
    const runCommand = sb.runCommand.bind(sb);
    const selectedByRound: number[] = [];
    const manifestEntriesByRound: number[] = [];
    const baselinePathsByRound: string[] = [];
    const paginationModes: string[] = [];
    sb.runCommand = async (...args) => {
      const result = await runCommand(...args);
      if (args[0] === "bash" && result.exitCode === 0) {
        const metadata = JSON.parse(result.stdout) as { selectedCount: number; manifestCount: number };
        selectedByRound.push(metadata.selectedCount);
        manifestEntriesByRound.push(metadata.manifestCount);
        baselinePathsByRound.push(args[1][13] ?? "");
        paginationModes.push(args[1][20] ?? "");
      }
      return result;
    };

    try {
      const result = await pullWorkspaceFromSandbox(sb, ws, {
        pushDeletionBaseline: makeDeletionBaseline({}),
        sandboxProjectRoot: sandboxRoot,
        limitsForTestOnly: TEST_BRIDGE_LIMITS,
      });

      expect(selectedByRound).toEqual([TEST_BRIDGE_MAX_FILES, TEST_BRIDGE_MAX_FILES, 1]);
      expect(selectedByRound.reduce((sum, value) => sum + value, 0)).toBe(totalFiles);
      expect(result.count).toBe(totalFiles);
      expect(result.bytes).toBe(0);
      expect(result.completion).toBe("completed");
      expect(result.truncation).toBeUndefined();
      expect(result.skipped.file_count_cap).toBeUndefined();
      expect(result.skipped.total_cap).toBeUndefined();
      expect(await readFile(join(ws, `generated-${String(totalFiles - 1).padStart(5, "0")}.txt`), "utf8")).toBe("");
      // Only the first command emits the full manifest. The second and
      // third content pages advance through the stable plan by byte offset and
      // therefore emit no re-enumerated or re-hashed manifest entries.
      expect(manifestEntriesByRound).toEqual([totalFiles, 0, 0]);
      expect(baselinePathsByRound).toEqual([expect.stringMatching(/\.baseline$/), "", ""]);
      expect(paginationModes).toEqual(["create", "resume", "resume"]);
      const receipt = buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: result,
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [],
        projectFilesStatus: "completed",
        projectFiles: {
          projectId: "00000000-0000-0000-0000-000000000001",
          synced: 0,
          syncedPaths: [],
          confirmedPaths: [],
          deletedPaths: [],
          deletedFolderPaths: [],
          createdFolderPaths: [],
          skipped: {},
        },
      });
      expect(receipt.pull.skipped.find((entry) => entry.reason === "file_count_cap")).toBeUndefined();
      expect(receipt.pull.skipped.find((entry) => entry.reason === "total_cap")).toBeUndefined();
      expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, 120_000);

  test.each([
    "null",
    "metadata",
    "count",
    "plan",
    "archive",
  ] as const)("a later convergence-round %s failure withholds deletion after retaining safely transferred bytes", async (failure) => {
    const ws = await mkdtemp(join(tmpdir(), `bridge-later-round-${failure}-failure-`));
    await writeFile(join(ws, "delete-me.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "generated.txt")]: "safe" });
    const runCommandReal = sb.runCommand.bind(sb);
    const readFileReal = sb.readFile.bind(sb);
    let projectRound = 0;
    sb.runCommand = async (cmd, args, opts) => {
      if (cmd === "bash" && args[8] === "task_project") {
        projectRound++;
        if (projectRound === 2 && failure === "null") throw new Error("later project enumeration failed");
        if (projectRound === 2 && failure === "plan" && args[15]) {
          sb.fs.delete(resolve(opts?.cwd ?? ws, args[15]));
        }
      }
      const result = await runCommandReal(cmd, args, opts);
      if (projectRound === 2 && failure === "metadata") {
        const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
        return { ...result, stdout: JSON.stringify({ ...metadata, paginationNextOffset: 0 }) };
      }
      if (projectRound === 2 && failure === "count") {
        const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
        return {
          ...result,
          stdout: JSON.stringify({ ...metadata, selectionComplete: false, fileCountCap: 1, paginationCount: 2 }),
        };
      }
      if (cmd !== "bash" || args[8] !== "task_project" || projectRound !== 1) return result;
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return { ...result, stdout: JSON.stringify({ ...metadata, selectionComplete: false, fileCountCap: 1 }) };
    };
    sb.readFile = async (path) => {
      if (projectRound === 2 && failure === "archive" && path.endsWith(".tar")) {
        throw new Error("later archive read failed");
      }
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "delete-me.txt": "durable" }),
    });

    expect(projectRound).toBe(2);
    expect(await readFile(join(ws, "generated.txt"), "utf8")).toBe("safe");
    expect(await readFile(join(ws, "delete-me.txt"), "utf8")).toBe("durable");
    expect(result.count).toBe(1);
    expect(result.bytes).toBe(4);
    expect(result.skipped.file_count_cap).toBe(1);
    const failureSkip =
      failure === "null" || failure === "plan"
        ? "enumerate_failed"
        : failure === "metadata" || failure === "count"
          ? "archive_metadata_invalid"
          : "archive_unreadable";
    expect(result.skipped[failureSkip]).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
      fileCountCap: 1,
    });
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: result,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [],
      projectFilesStatus: "completed",
      projectFiles: {
        projectId: "00000000-0000-0000-0000-000000000001",
        synced: 0,
        syncedPaths: [],
        confirmedPaths: [],
        deletedPaths: [],
        deletedFolderPaths: [],
        createdFolderPaths: [],
        skipped: {},
      },
    });
    expect(receipt.pull.skipped).toContainEqual({
      reason: "file_count_cap",
      count: 1,
      unit: "operations",
      paths: [],
    });
    expect(receipt.loss).toEqual({ certainty: "unknown", knownPaths: [] });
    const nextPush = await pushWorkspaceToSandbox(sb, ws, { incremental: true });
    expect(nextPush.count).toBe(2);
    expect(nextPush.skipped.digest_match).toBeUndefined();
  });

  test("keeps host and sandbox archive enumeration on the measured 200k-entry limit", () => {
    expect(MAX_BRIDGE_SCANNED_ENTRIES).toBe(200_000);
    expect(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES).toBe(MAX_BRIDGE_SCANNED_ENTRIES);
    // The initial immutable plan still performs one bounded full-tree
    // enumeration/hash pass. Later pages advance by byte cursor without
    // repeating it; the timeout remains sized for that one worst-case pass.
    expect(PULL_ENUMERATION_TIMEOUT_MS).toBe(300_000);
  });

  test("degrades an over-entry-cap project snapshot to a typed skip without aborting pull", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-project-entry-cap-pull-"));
    const paths = Array.from({ length: MAX_BRIDGE_SCANNED_ENTRIES + 1 }, (_, index) =>
      join(ws, `host-${String(index).padStart(5, "0")}.txt`),
    );
    for (let offset = 0; offset < paths.length; offset += 500) {
      await Promise.all(paths.slice(offset, offset + 500).map((path) => writeFile(path, "")));
    }
    const sb = makeMemSandbox({ [join(ws, "generated.txt")]: "generated" });

    try {
      const result = await pullWorkspaceFromSandbox(sb, ws);

      expect(await readFile(join(ws, "generated.txt"), "utf-8")).toBe("generated");
      expect(result.completion).toBe("incomplete");
      expect(result.skipped.entry_count_cap).toBe(1);
      expect(result.skipped.delete_unsafe_truncated).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 90_000);

  test("pulls a binary-safe archive with one static command after reading the project's ignore setting", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-archive-"));
    const sb = makeMemSandbox();
    const binary = Buffer.from([0, 1, 2, 255, 0, 127]);
    sb.fs.set(join(ws, "index.html"), Buffer.from("<html>"));
    sb.fs.set(join(ws, "assets/blob.bin"), binary);
    const commands: Array<{ cmd: string; args: string[]; cwd: string | undefined }> = [];
    const reads: string[] = [];
    const runCommandReal = sb.runCommand.bind(sb);
    const readFileReal = sb.readFile.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      commands.push({ cmd, args, cwd: opts?.cwd });
      return runCommandReal(cmd, args, opts);
    };
    sb.readFile = async (path) => {
      reads.push(path);
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(commands).toHaveLength(2);
    // The project's own ignore setting is read first, as data, from the project root.
    expect(commands[0]).toEqual({
      cmd: "/usr/bin/python3",
      args: ["-I", "-c", PROJECT_DRIVE_OPS_SCRIPT, resolve(ws), "read", "somic.runtime.json", String(64 * 1024)],
      cwd: undefined,
    });
    const scan = commands[1];
    expect(scan?.cmd).toBe("bash");
    expect(scan?.cwd).toBe(resolve(ws));
    expect(scan?.args).toHaveLength(21);
    expect(scan?.args.slice(0, 3)).toEqual(["-lc", expect.any(String), "file-bridge"]);
    expect(scan?.args[1]).not.toContain(resolve(ws));
    expect(scan?.args[3]).toMatch(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.scan$/);
    expect(scan?.args[4]).toMatch(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.list$/);
    expect(scan?.args[5]).toMatch(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.tar$/);
    expect(scan?.args[6]).toMatch(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.directories$/);
    expect(scan?.args[7]).toMatch(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.manifest$/);
    expect(scan?.args.slice(8)).toEqual([
      "task_project",
      String(MAX_BRIDGE_FILES),
      String(MAX_BRIDGE_TOTAL_BYTES),
      String(MAX_BRIDGE_SCANNED_ENTRIES),
      String(32 * 1024 * 1024),
      expect.stringMatching(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.baseline$/),
      expect.stringMatching(/^[a-f0-9]{32}$/),
      expect.stringMatching(/^\/tmp\/\.somic-pull-[a-f0-9]{32}\.pages$/),
      expect.stringMatching(/^[a-f0-9]{32}$/),
      "0",
      "0",
      "0",
      "create",
    ]);
    expect(reads).toHaveLength(2);
    expect(await readFile(join(ws, "assets/blob.bin"))).toEqual(binary);
    expect(result).toMatchObject({ count: 2, bytes: binary.byteLength + 6 });
    expect(result.changedPaths).toEqual(["assets/blob.bin", "index.html"]);
    expect(result.deletedPaths).toEqual([]);
  });

  test("materializes the fixed crashed-Cursor write through an ordinary archive pull from a Vercel-shaped root", async () => {
    const hostWorkspace = await mkdtemp(join(tmpdir(), "bridge-cursor-crash-host-"));
    const sandboxProjectRoot = "/vercel/sandbox/artifacts/test-task";
    const sb = makeMemSandbox({ [join(sandboxProjectRoot, "scripted.txt")]: "scripted provider result\n" });
    const commands: string[] = [];
    const runCommand = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, options) => {
      commands.push(cmd);
      return runCommand(cmd, args, options);
    };

    try {
      const result = await pullWorkspaceFromSandbox(sb, hostWorkspace, {
        sandboxProjectRoot,
        allowHostDeletions: false,
      });

      // The ignore-setting read, then the one archive scan.
      expect(commands).toEqual(["/usr/bin/python3", "bash"]);
      // A failed turn disables host deletion authority, so the bridge correctly
      // reports an incomplete deletion pass while still materializing its bytes.
      expect(result).toMatchObject({ completion: "incomplete", changedPaths: ["scripted.txt"] });
      expect(await readFile(join(hostWorkspace, "scripted.txt"), "utf8")).toBe("scripted provider result\n");
    } finally {
      await rm(hostWorkspace, { recursive: true, force: true });
    }
  });

  test("real archive selection omits digest-confirmed unchanged bytes and transfers same-size edits", async () => {
    const host = await mkdtemp(join(tmpdir(), "bridge-delta-host-"));
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-delta-sandbox-"));
    await Promise.all([
      writeFile(join(host, "same.txt"), "same"),
      writeFile(join(host, "edit.txt"), "aaaa"),
      writeFile(join(sandbox, "same.txt"), "same"),
      writeFile(join(sandbox, "edit.txt"), "bbbb"),
      writeFile(join(sandbox, "new.txt"), "new"),
    ]);
    const local = makeLocalSandbox();
    const readFileReal = local.readFile.bind(local);
    let archivedPaths: string[] = [];
    local.readFile = async (path) => {
      const content = await readFileReal(path);
      if (path.endsWith(".tar") && content) archivedPaths = [...(await new Bun.Archive(content).files()).keys()];
      return content;
    };

    const result = await pullWorkspaceFromSandbox(local, host, {
      allowHostDeletions: false,
      sandboxProjectRoot: sandbox,
    });

    expect(archivedPaths.sort()).toEqual(["edit.txt", "new.txt"]);
    expect(result).toMatchObject({ count: 2, bytes: 7, changedPaths: ["edit.txt", "new.txt"] });
    expect(await readFile(join(host, "same.txt"), "utf-8")).toBe("same");
    expect(await readFile(join(host, "edit.txt"), "utf-8")).toBe("bbbb");
  });

  test("ordered negation filters conservative scanner extras without failing or deleting host files", async () => {
    if (process.platform !== "linux") return;
    const host = await mkdtemp(join(tmpdir(), "bridge-negation-host-"));
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-negation-sandbox-"));
    const config = JSON.stringify({ ignore: ["*.txt", "!keep.txt"] });
    try {
      await Promise.all([
        writeFile(join(host, "somic.runtime.json"), config),
        writeFile(join(host, "n01.txt"), "durable host bytes"),
        writeFile(join(sandbox, "somic.runtime.json"), config),
        writeFile(join(sandbox, "a01.txt"), "ignored first page"),
        writeFile(join(sandbox, "keep.txt"), "edited by agent"),
        writeFile(join(sandbox, "n01.txt"), "ignored sandbox bytes"),
      ]);

      const baseline = makeDeletionBaseline({
        "somic.runtime.json": config,
        "n01.txt": "durable host bytes",
      });
      baseline.projectIgnore = compileWorkspaceIgnoreEntries(["*.txt", "!keep.txt"], ["somic.runtime.json"]).rules;
      const result = await pullWorkspaceFromSandbox(makeLocalSandbox(), host, {
        sandboxProjectRoot: sandbox,
        pushDeletionBaseline: baseline,
        limitsForTestOnly: { maxFiles: 1, maxBytes: MAX_BRIDGE_TOTAL_BYTES },
      });

      expect(result.completion).toBe("completed");
      expect(result.skipped.manifest_path_disallowed).toBeUndefined();
      expect(await readFile(join(host, "keep.txt"), "utf8")).toBe("edited by agent");
      expect(await readFile(join(host, "n01.txt"), "utf8")).toBe("durable host bytes");
      expect(result.deletedPaths).not.toContain("n01.txt");
    } finally {
      await rm(host, { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("a real Next/Nuxt archive pull settles source and build output without cache manifest failures", async () => {
    if (process.platform !== "linux") return;
    const host = await mkdtemp(join(tmpdir(), "bridge-framework-cache-host-"));
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-framework-cache-sandbox-"));
    const sourcePath = "src/page.tsx";
    const retainedOutputs = [
      ".somic-thin-prompt-stale",
      "node_modules/pkg/index.js",
      ".next/cache/webpack/client/0.pack",
      "apps/web/.nuxt/cache/build.json",
      ".next/static/build-id/app.js",
      ".next/server/app/page.html",
      "apps/web/.nuxt/dist/server.mjs",
    ];

    try {
      await mkdir(join(host, dirname(sourcePath)), { recursive: true });
      await writeFile(join(host, sourcePath), "export const title = 'before';\n");
      for (const path of [sourcePath, ...retainedOutputs]) {
        await mkdir(join(sandbox, dirname(path)), { recursive: true });
        await writeFile(join(sandbox, path), `sandbox:${path}\n`);
      }

      const result = await pullWorkspaceFromSandbox(makeLocalSandbox(), host, {
        sandboxProjectRoot: sandbox,
        pushDeletionBaseline: makeDeletionBaseline({ [sourcePath]: "export const title = 'before';\n" }),
      });

      expect(result.completion).toBe("completed");
      expect(result.truncation).toBeUndefined();
      expect(result.skipped.manifest_invalid).toBeUndefined();
      expect(result.skipped.manifest_path_disallowed).toBeUndefined();
      expect(result.skipped.manifest_malformed).toBeUndefined();
      expect(await readFile(join(host, sourcePath), "utf8")).toBe(`sandbox:${sourcePath}\n`);
      for (const path of retainedOutputs) {
        expect(await readFile(join(host, path), "utf8")).toBe(`sandbox:${path}\n`);
      }
      const changedPaths = [sourcePath, ...retainedOutputs];
      const receipt = buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: result,
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: changedPaths.map((path) => ({ path, deleted: false })),
        projectFilesStatus: "completed",
        projectFiles: {
          projectId: "00000000-0000-0000-0000-000000000001",
          synced: changedPaths.length,
          syncedPaths: changedPaths,
          confirmedPaths: changedPaths,
          deletedPaths: [],
          deletedFolderPaths: [],
          createdFolderPaths: [],
          skipped: {},
        },
      });
      expect(receipt.stage).toBe("complete");
      expect(receipt.pull.skipped).toEqual([]);
      expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
    } finally {
      await rm(host, { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("real archive capability probe falls through from incompatible sha256sum to working OpenSSL", async () => {
    const host = await mkdtemp(join(tmpdir(), "bridge-delta-openssl-host-"));
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-delta-openssl-sandbox-"));
    const fakeBin = await mkdtemp(join(tmpdir(), "bridge-delta-openssl-bin-"));
    await Promise.all([writeFile(join(host, "same.txt"), "same"), writeFile(join(sandbox, "same.txt"), "same")]);
    await writeFile(join(fakeBin, "sha256sum"), "#!/bin/sh\nexit 64\n");
    await writeFile(
      join(fakeBin, "openssl"),
      `#!/bin/sh
for argument do file="$argument"; done
case "$(cat "$file")" in
  "") digest="${sha256Hex("")}" ;;
  same) digest="${sha256Hex("same")}" ;;
  *) exit 65 ;;
esac
printf '%s *%s\\n' "$digest" "$file"
`,
    );
    await Promise.all([chmod(join(fakeBin, "sha256sum"), 0o755), chmod(join(fakeBin, "openssl"), 0o755)]);
    const toolPath = `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`;
    const bashEnv = join(fakeBin, "bash-env");
    await writeFile(bashEnv, `export PATH="${toolPath}"\n`);
    const local = makeLocalSandbox({
      ...process.env,
      BASH_ENV: bashEnv,
      PATH: toolPath,
    });
    const runCommandReal = local.runCommand.bind(local);
    let metadata: Record<string, unknown> | undefined;
    local.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      if (result.exitCode === 0) metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return result;
    };

    const result = await pullWorkspaceFromSandbox(local, host, {
      allowHostDeletions: false,
      sandboxProjectRoot: sandbox,
    });

    expect(metadata).toMatchObject({
      hashAlgorithm: "openssl",
      manifestDigestComplete: true,
      selectedCount: 0,
      baselineIdentity: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect(result.count).toBe(0);
    expect(result.changedPaths).toEqual([]);
    expect(result.skipped.delta_hash_unavailable).toBeUndefined();
  });

  test("real archive reports unavailable hashing and safely transfers full content when both probes fail", async () => {
    const host = await mkdtemp(join(tmpdir(), "bridge-delta-no-hash-host-"));
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-delta-no-hash-sandbox-"));
    const fakeBin = await mkdtemp(join(tmpdir(), "bridge-delta-no-hash-bin-"));
    await Promise.all([writeFile(join(host, "same.txt"), "same"), writeFile(join(sandbox, "same.txt"), "same")]);
    await Promise.all(
      ["sha256sum", "openssl"].map(async (tool) => {
        await writeFile(join(fakeBin, tool), "#!/bin/sh\nexit 64\n");
        await chmod(join(fakeBin, tool), 0o755);
      }),
    );
    const toolPath = `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`;
    const bashEnv = join(fakeBin, "bash-env");
    await writeFile(bashEnv, `export PATH="${toolPath}"\n`);
    const local = makeLocalSandbox({
      ...process.env,
      BASH_ENV: bashEnv,
      PATH: toolPath,
    });
    const runCommandReal = local.runCommand.bind(local);
    let metadata: Record<string, unknown> | undefined;
    local.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      if (result.exitCode === 0) metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return result;
    };

    const result = await pullWorkspaceFromSandbox(local, host, {
      allowHostDeletions: false,
      sandboxProjectRoot: sandbox,
    });

    expect(metadata).toMatchObject({
      hashAlgorithm: null,
      manifestDigestComplete: false,
      selectedCount: 1,
      baselineIdentity: null,
    });
    expect(result.count).toBe(1);
    expect(result.changedPaths).toEqual([]);
    expect(result.skipped.delta_hash_unavailable).toBe(1);
  });

  test.each([
    "upload failure",
    "untrusted bytes",
    "hash binary unavailable",
  ])("%s falls back to full L1 content instead of omitting bytes", async (failure) => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-delta-fallback-"));
    await writeFile(join(ws, "same.txt"), "same");
    const sb = makeMemSandbox({ [join(ws, "same.txt")]: "same" });
    if (failure === "upload failure") sb.failBaselineWrites = true;
    if (failure === "untrusted bytes") sb.corruptBaselineWrites = true;
    if (failure === "hash binary unavailable") sb.hashingAvailable = false;

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(sb.archiveSelections.get("task_project")).toEqual(["same.txt"]);
    expect(result.count).toBe(1);
    expect(result.completion).toBe("incomplete");
    if (failure === "upload failure") expect(result.skipped.delta_baseline_unavailable).toBe(1);
    if (failure === "hash binary unavailable") expect(result.skipped.delta_hash_unavailable).toBe(1);
  });

  test("reports only host paths whose bytes actually changed", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-changed-paths-"));
    await writeFile(join(ws, "same.txt"), "same");
    await writeFile(join(ws, "changed.txt"), "before");
    const sb = makeMemSandbox({
      [join(ws, "same.txt")]: "same",
      [join(ws, "changed.txt")]: "after",
      [join(ws, "new.txt")]: "new",
    });

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(result.changedPaths).toEqual(["changed.txt", "new.txt"]);
    expect(result.deletedPaths).toEqual([]);
  });

  test("runs both real archive roots and preserves exact project plus active-context bytes", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-pull-real-archive-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const textPath = join(ws, "index.html");
    const binaryPath = join(ws, "assets/blob.bin");
    const unicodePath = join(ws, "notes", "нотатки.txt");
    const emptyPath = join(ws, "empty.txt");
    const hiddenPath = join(ws, ".hidden.txt");
    const contextPath = join(ws, ".context", "chat-a", ".codex", "session.jsonl");
    const externalContextPath = join(chatContextRoot, ".codex", "session.jsonl");
    const siblingContextPath = join(ws, ".context", "chat-b", ".codex", "session.jsonl");
    const otherDotPath = join(ws, ".contextual", "leak.txt");
    const nodeModulesFilePath = join(ws, "ordinary", "node_modules");
    const nodeModulesChildPath = join(ws, "vendor", "node_modules", "dep.js");
    const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
    const unicode = "кирилиця";
    await Promise.all([
      mkdir(dirname(binaryPath), { recursive: true }),
      mkdir(dirname(unicodePath), { recursive: true }),
      mkdir(dirname(contextPath), { recursive: true }),
      mkdir(dirname(externalContextPath), { recursive: true }),
      mkdir(dirname(siblingContextPath), { recursive: true }),
      mkdir(dirname(otherDotPath), { recursive: true }),
      mkdir(dirname(nodeModulesFilePath), { recursive: true }),
      mkdir(dirname(nodeModulesChildPath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(textPath, "<html>"),
      writeFile(binaryPath, binary),
      writeFile(unicodePath, unicode),
      writeFile(emptyPath, ""),
      writeFile(hiddenPath, "ignored"),
      writeFile(contextPath, "provider state"),
      writeFile(externalContextPath, "external provider state"),
      writeFile(siblingContextPath, "sibling state"),
      writeFile(otherDotPath, "ignored"),
      writeFile(nodeModulesFilePath, "ignored"),
      writeFile(nodeModulesChildPath, "ignored"),
    ]);
    const local = makeLocalSandbox();
    const runCommandReal = local.runCommand.bind(local);
    const readFileReal = local.readFile.bind(local);
    let archiveCommands = 0;
    let archiveReads = 0;
    let archiveContainsIgnoredPath = false;
    local.readFile = async (path) => {
      const content = await readFileReal(path);
      if (path.endsWith(".tar") && content) {
        archiveReads++;
        archiveContainsIgnoredPath ||=
          content.includes(Buffer.from(".context/chat-a")) || content.includes(Buffer.from(".context/chat-b"));
      }
      return content;
    };
    local.runCommand = async (cmd, args, opts) => {
      if (cmd === "bash" && (args[8] === "project" || args[8] === "chat_context")) archiveCommands++;
      return runCommandReal(cmd, args, opts);
    };

    const result = await pullWorkspaceFromSandbox(local, ws, {
      allowHostDeletions: false,
      chatContextRoot,
    });

    expect(archiveCommands).toBe(2);
    // Both roots reach archive validation, including a regular file named
    // `node_modules` and a dependency tree in the project root.
    expect(archiveReads).toBe(2);
    expect(archiveContainsIgnoredPath).toBe(true);
    expect(await readFile(textPath, "utf-8")).toBe("<html>");
    expect(await readFile(binaryPath)).toEqual(binary);
    expect(await readFile(unicodePath, "utf-8")).toBe(unicode);
    expect(await readFile(emptyPath)).toEqual(Buffer.alloc(0));
    expect(await readFile(contextPath, "utf-8")).toBe("provider state");
    expect(await readFile(externalContextPath, "utf-8")).toBe("external provider state");
    expect(await readFile(siblingContextPath, "utf-8")).toBe("sibling state");
    expect(await readFile(hiddenPath, "utf-8")).toBe("ignored");
    expect(await readFile(otherDotPath, "utf-8")).toBe("ignored");
    expect(await readFile(nodeModulesFilePath, "utf-8")).toBe("ignored");
    expect(await readFile(nodeModulesChildPath, "utf-8")).toBe("ignored");
    expect(result).toMatchObject({ count: 0, bytes: 0 });
    expect(result.changedPaths).toEqual([]);
  });

  test("formerly reserved project files consume archive budget and appear in the pull", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-ignore-budget-"));
    const sb = makeMemSandbox();
    for (let index = 0; index <= TEST_BRIDGE_MAX_FILES; index++) {
      sb.fs.set(join(ws, ".studio", `private-${index}.js`), Buffer.from("ignored"));
    }
    sb.fs.set(join(ws, ".somic", "private"), Buffer.from("ignored"));
    sb.fs.set(join(ws, "z-normal.txt"), Buffer.from("ok"));
    let metadata: Record<string, unknown> | null = null;
    let archivedPaths: string[] = [];
    const runCommandReal = sb.runCommand.bind(sb);
    const readFileReal = sb.readFile.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return result;
    };
    sb.readFile = async (path) => {
      const content = await readFileReal(path);
      if (path.endsWith(".tar") && content) {
        archivedPaths = [...(await new Bun.Archive(content).files()).keys()];
      }
      return content;
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(metadata).toMatchObject({
      selectedCount: TEST_BRIDGE_MAX_FILES + 3,
      selectedBytes: 464,
      selectionComplete: true,
    });
    expect(archivedPaths).toContain(".somic/private");
    expect(archivedPaths).toContain(".studio/private-0.js");
    expect(archivedPaths).toContain("z-normal.txt");
    expect((await readFile(join(ws, ".studio/private-0.js"))).toString()).toBe("ignored");
    expect((await readFile(join(ws, "z-normal.txt"))).toString()).toBe("ok");
    expect(result.count).toBe(TEST_BRIDGE_MAX_FILES + 3);
  });

  test("malformed metadata mutates nothing and cleans every host-known temp path", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-malformed-metadata-"));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    let reads = 0;
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      return { ...result, stdout: "{broken\0metadata" };
    };
    const readFileReal = sb.readFile.bind(sb);
    sb.readFile = async (path) => {
      reads++;
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect(reads).toBe(0);
    expect((await readFile(join(ws, "keep.txt"))).toString()).toBe("durable");
    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
    expect([...sb.fs.keys()].some((path) => path.includes("/.somic-pull-"))).toBe(false);
    expect(result.skipped.archive_metadata_invalid).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
    });
  });

  test.each([
    ["manifest", ".manifest", "manifest_unreadable"],
    ["archive", ".tar", "archive_unreadable"],
  ] as const)("a project %s read failure withholds deletion and reports structural truncation", async (_name, suffix, reason) => {
    const ws = await mkdtemp(join(tmpdir(), `bridge-pull-${_name}-unreadable-`));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    sb.readFile = async (path) => (path.endsWith(suffix) ? null : readFileReal(path));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep.txt": "durable" }),
    });

    expect(await readFile(join(ws, "keep.txt"), "utf-8")).toBe("durable");
    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    expect(result.skipped[reason]).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
    });
  });

  test.each([
    ["manifest", ".manifest", "manifest_unreadable"],
    ["archive", ".tar", "archive_unreadable"],
  ] as const)("a rejected project %s read returns structural truncation", async (_name, suffix, reason) => {
    const ws = await mkdtemp(join(tmpdir(), `bridge-pull-${_name}-rejected-`));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    sb.readFile = async (path) => {
      if (path.endsWith(suffix)) throw new Error(`${_name} backend read failed`);
      return readFileReal(path);
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep.txt": "durable" }),
    });

    expect(await readFile(join(ws, "keep.txt"), "utf-8")).toBe("durable");
    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    expect(result.skipped[reason]).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
    });
  });

  test("one unsafe manifest entry rejects the whole manifest before content or deletion applies", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-unsafe-manifest-"));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      const manifestPath = metadata.manifestPath as string;
      const manifest = Buffer.concat([manifestEntry("new.txt", "sandbox"), manifestEntry("../escape.txt", "x")]);
      sb.fs.set(resolve(ws, manifestPath), manifest);
      return {
        ...result,
        stdout: JSON.stringify({ ...metadata, manifestBytes: manifest.byteLength, manifestCount: 2 }),
      };
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep.txt": "durable" }),
    });

    expect(await readFile(join(ws, "keep.txt"), "utf-8")).toBe("durable");
    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    expect(result.skipped.manifest_path_disallowed).toBe(1);
    expect(result.deleted).toBe(0);
  });

  test("archive byte-size mismatches fail before host writes/deletes and clean temp paths", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-truncated-archive-"));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const readFileReal = sb.readFile.bind(sb);
    sb.readFile = async (path) => {
      const content = await readFileReal(path);
      return path.endsWith(".tar") && content ? content.subarray(0, content.byteLength - 1) : content;
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect((await readFile(join(ws, "keep.txt"))).toString()).toBe("durable");
    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
    expect([...sb.fs.keys()].some((path) => path.includes("/.somic-pull-"))).toBe(false);
    expect(result.skipped.archive_size_mismatch).toBe(1);
    expect(result.deleted).toBe(0);
  });

  test("archive selected-content size mismatches fail before any host write", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-content-size-mismatch-"));
    const sb = makeMemSandbox({ [join(ws, "new.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return { ...result, stdout: JSON.stringify({ ...metadata, selectedBytes: Number(metadata.selectedBytes) + 1 }) };
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    await expect(readFile(join(ws, "new.txt"))).rejects.toThrow();
    expect(result.skipped.archive_size_mismatch).toBe(1);
    expect(result.deleted).toBe(0);
  });

  test("an explicit provider-internal archive entry rejects the whole archive before any host write", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-ignored-archive-entry-"));
    await writeFile(join(ws, "keep.txt"), "durable");
    const sb = makeMemSandbox({ [join(ws, "safe.txt")]: "safe" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      if (cmd !== "bash") return result;
      const archivePath = args[5];
      if (!archivePath) throw new Error("missing archive path");
      const archive = Buffer.from(
        await new Bun.Archive({
          "safe.txt": Buffer.from("safe"),
          ".somic/private": Buffer.from("x"),
        }).bytes(),
      );
      sb.fs.set(join(ws, archivePath), archive);
      return {
        ...result,
        stdout: JSON.stringify({
          ...(JSON.parse(result.stdout) as Record<string, unknown>),
          archiveBytes: archive.byteLength,
          selectedCount: 2,
          selectedBytes: 5,
        }),
      };
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect((await readFile(join(ws, "keep.txt"))).toString()).toBe("durable");
    await expect(readFile(join(ws, "safe.txt"))).rejects.toThrow();
    await expect(readFile(join(ws, ".somic/private"))).rejects.toThrow();
    await expect(readFile(join(ws, WORKSPACE_PUSH_PROVENANCE_FILE))).rejects.toThrow();
    expect(result.skipped.archive_invalid).toBe(1);
    expect(result.deleted).toBe(0);
  });

  test("command failure cleans host-known pull scratch paths", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-command-failure-"));
    const sb = makeMemSandbox();
    sb.runCommand = async (_cmd, args) => {
      const scratchPaths = [...args.slice(3, 8), args[13], args[15]].filter((value): value is string => Boolean(value));
      for (const path of scratchPaths) {
        sb.fs.set(resolve(ws, path), Buffer.from("temp"));
      }
      return { exitCode: 1, stdout: "", stderr: "find failed" };
    };

    const result = await pullWorkspaceFromSandbox(sb, ws);

    expect([...sb.fs.keys()].some((path) => path.includes("/.somic-pull-"))).toBe(false);
    expect(result.skipped.enumerate_failed).toBe(1);
  });

  test("an oversized content file does not hide deletions from the complete manifest", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-truncated-delete-"));
    await writeFile(join(ws, "keep.txt"), "host");
    await writeFile(join(ws, "gone.txt"), "precious");
    const sb = makeMemSandbox({
      [join(ws, "keep.txt")]: "sandbox",
      [join(ws, "oversized.bin")]: "placeholder",
    });
    sb.fileSizes.set(join(ws, "oversized.bin"), MAX_BRIDGE_FILE_BYTES + 1);

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        "keep.txt": "host",
        "gone.txt": "precious",
      }),
    });

    expect((await readFile(join(ws, "keep.txt"))).toString()).toBe("sandbox");
    await expect(readFile(join(ws, "gone.txt"))).rejects.toThrow();
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.oversized).toBe(1);
    expect(result.skipped.delete_unsafe_truncated).toBeUndefined();
    expect(result.deleted).toBe(1);
  });

  test("a total-cap-truncated content selection keeps complete-manifest deletion authority", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-total-cap-"));
    await writeFile(join(ws, "keep.txt"), "host");
    const sb = makeMemSandbox({ [join(ws, "keep.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return { ...result, stdout: JSON.stringify({ ...metadata, selectionComplete: false, totalCap: 1 }) };
    };

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep.txt": "host" }),
    });

    expect(result.completion).toBe("incomplete");
    // Page caps describe the current unresolved remainder, not cumulative
    // attempts. The repeated no-progress page therefore keeps one honest cap.
    expect(result.skipped.total_cap).toBe(1);
    expect(result.skipped.delete_unsafe_truncated).toBeUndefined();
  });

  test("content truncation reports withheld deletions when the push baseline was incomplete", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pull-incomplete-push-baseline-"));
    await writeFile(join(ws, "keep.txt"), "host");
    await writeFile(join(ws, "gone.txt"), "precious");
    const sb = makeMemSandbox({ [join(ws, "keep.txt")]: "sandbox" });
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, opts) => {
      const result = await runCommandReal(cmd, args, opts);
      const metadata = JSON.parse(result.stdout) as Record<string, unknown>;
      return { ...result, stdout: JSON.stringify({ ...metadata, selectionComplete: false, totalCap: 1 }) };
    };
    const baseline = makeDeletionBaseline({ "keep.txt": "host", "gone.txt": "precious" });
    baseline.project.selectionComplete = false;

    const result = await pullWorkspaceFromSandbox(sb, ws, { pushDeletionBaseline: baseline });

    expect(await readFile(join(ws, "gone.txt"), "utf-8")).toBe("precious");
    expect(result.deleted).toBe(0);
    expect(result.skipped.delete_unsafe_truncated).toBeGreaterThanOrEqual(1);
    expect(result.truncation).toMatchObject({ kind: "transient", manifestComplete: false });
  });

  test("mirrors generated files and only the exact external context root", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-pull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sb = makeMemSandbox({
      [join(ws, "index.html")]: "<html>",
      [join(ws, "images/hero.png")]: "PNGDATA",
      [join(ws, ".context/chat-a/somic-artifacts.json")]: `{"preferredPath":"deck/index.html"}`,
      [join(ws, ".context/chat-a/.codex/session.jsonl")]: "provider state",
      [join(chatContextRoot, "somic-artifacts.json")]: `{"preferredPath":"deck/index.html"}`,
      [join(chatContextRoot, ".codex/session.jsonl")]: "external provider state",
      [join(ws, ".codex/session.json")]: "internal",
      [join(ws, ".contextual/leak.txt")]: "not context",
      [join(ws, "node_modules/dep.js")]: "dep",
    });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
    });

    expect((await readFile(join(ws, "index.html"))).toString()).toBe("<html>");
    expect((await readFile(join(ws, "images", "hero.png"))).toString()).toBe("PNGDATA");
    expect((await readFile(join(chatContextRoot, "somic-artifacts.json"))).toString()).toContain("preferredPath");
    expect((await readFile(join(chatContextRoot, ".codex", "session.jsonl"))).toString()).toBe(
      "external provider state",
    );
    expect((await readFile(join(ws, ".context", "chat-a", "somic-artifacts.json"))).toString()).toContain(
      "preferredPath",
    );
    expect((await readFile(join(ws, ".codex", "session.json"))).toString()).toBe("internal");
    expect(await readFile(join(ws, ".contextual", "leak.txt"), "utf8")).toBe("not context");
    expect((await readFile(join(ws, "node_modules", "dep.js"))).toString()).toBe("dep");
    expect(result.count).toBe(9);
    expect(result.changedPaths).toEqual([
      ".codex/session.json",
      ".context/chat-a/.codex/session.jsonl",
      ".context/chat-a/somic-artifacts.json",
      ".contextual/leak.txt",
      "images/hero.png",
      "index.html",
      "node_modules/dep.js",
    ]);
  });

  test("propagates deletes only inside the exact active external context", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-delete-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const siblingContextRoot = await publishTestChatContext(ws, "chat-b");
    await mkdir(join(chatContextRoot, ".codex"), { recursive: true });
    await mkdir(join(siblingContextRoot, ".codex"), { recursive: true });
    await writeFile(join(chatContextRoot, ".codex/keep.jsonl"), "before");
    await writeFile(join(chatContextRoot, ".codex/gone.jsonl"), "gone");
    await writeFile(join(siblingContextRoot, ".codex/sentinel.jsonl"), "sibling");
    const sb = makeMemSandbox({
      [join(ws, "keep.txt")]: "project",
      [join(chatContextRoot, ".codex/keep.jsonl")]: "after",
    });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      pushDeletionBaseline: makeDeletionBaseline(
        {},
        {
          ".codex/gone.jsonl": "gone",
          ".codex/keep.jsonl": "before",
        },
      ),
    });

    expect(await readFile(join(chatContextRoot, ".codex/keep.jsonl"), "utf-8")).toBe("after");
    await expect(readFile(join(chatContextRoot, ".codex/gone.jsonl"))).rejects.toThrow();
    expect(await readFile(join(siblingContextRoot, ".codex/sentinel.jsonl"), "utf-8")).toBe("sibling");
    expect(result.deleted).toBe(1);
    expect(result.deletedPaths).toEqual([]);
  });

  test("project deletion reads manifest paths when unchanged content is not transferred", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-project-manifest-delete-"));
    await writeFile(join(ws, "keep.txt"), "same");
    await writeFile(join(ws, "gone.txt"), "gone");
    const sb = makeMemSandbox({ [join(ws, "keep.txt")]: "same" });
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep.txt": "same", "gone.txt": "gone" }),
    });

    expect(await readFile(join(ws, "keep.txt"), "utf-8")).toBe("same");
    await expect(readFile(join(ws, "gone.txt"))).rejects.toThrow();
    expect(sb.archiveSelections.get("task_project")).toEqual([]);
    expect(result.deletedPaths).toEqual(["gone.txt"]);
  });

  test("internal seed deletion claims read manifest paths when content is not transferred", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-internal-manifest-delete-"));
    const rel = ".studio/refs/references/brief.pdf";
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), "same");
    const sb = makeMemSandbox({ [join(ws, rel)]: "same" });
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ [rel]: "same" }),
    });

    expect(await readFile(join(ws, rel), "utf-8")).toBe("same");
    expect(sb.archiveSelections.get("task_project")).toEqual([]);
    expect(result.deletedPaths).toEqual([]);
  });

  test("chat-context deletion reads manifest paths when unchanged content is not transferred", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-context-manifest-delete-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await mkdir(join(chatContextRoot, ".codex"), { recursive: true });
    await writeFile(join(chatContextRoot, ".codex/session.jsonl"), "same");
    const sb = makeMemSandbox({
      [join(ws, "project.txt")]: "project",
      [join(chatContextRoot, ".codex/session.jsonl")]: "same",
    });
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      pushDeletionBaseline: makeDeletionBaseline({}, { ".codex/session.jsonl": "same" }),
    });

    expect(await readFile(join(chatContextRoot, ".codex/session.jsonl"), "utf-8")).toBe("same");
    expect(sb.archiveSelections.get("chat_context")).toEqual([]);
    expect(result.deleted).toBe(0);
  });

  test("propagates agent deletes: removes host files no longer present in the sandbox", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-del-"));
    // Host starts with two files (seeded last turn).
    await writeFile(join(ws, "keep.html"), "<keep>");
    await writeFile(join(ws, "gone.html"), "<gone>");
    // Sandbox only has keep.html (agent deleted gone.html this turn).
    const sb = makeMemSandbox({ [join(ws, "keep.html")]: "<keep v2>" });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        "gone.html": "<gone>",
        "keep.html": "<keep>",
      }),
    });

    expect((await readFile(join(ws, "keep.html"))).toString()).toBe("<keep v2>");
    await expect(readFile(join(ws, "gone.html"))).rejects.toThrow();
    expect(result.completion).toBe("completed");
    expect(result.deleted).toBe(1);
    expect(result.changedPaths).toEqual(["keep.html"]);
    expect(result.deletedPaths).toEqual(["gone.html"]);
  });

  test("propagates renames: old path removed, new path written", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-rename-"));
    await writeFile(join(ws, "old.html"), "<v1>");
    const sb = makeMemSandbox({ [join(ws, "new.html")]: "<v1>" });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "old.html": "<v1>" }),
    });

    await expect(readFile(join(ws, "old.html"))).rejects.toThrow();
    expect((await readFile(join(ws, "new.html"))).toString()).toBe("<v1>");
    expect(result.deleted).toBe(1);
    expect(result.changedPaths).toEqual(["new.html"]);
    expect(result.deletedPaths).toEqual(["old.html"]);
  });

  test("never deletes a file another chat creates after this sandbox push", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-concurrent-create-"));
    await writeFile(join(ws, "keep.html"), "<keep>");
    await writeFile(join(ws, "deleted-by-agent.html"), "<gone>");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);

    sb.fs.delete(join(ws, "deleted-by-agent.html"));
    await writeFile(join(ws, "created-by-other-chat.html"), "<concurrent>");
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    await expect(readFile(join(ws, "deleted-by-agent.html"))).rejects.toThrow();
    expect(await readFile(join(ws, "created-by-other-chat.html"), "utf-8")).toBe("<concurrent>");
    expect(result.deletedPaths).toEqual(["deleted-by-agent.html"]);
  });

  test("deletes a push-time file another chat modified during the turn, and names it", async () => {
    // The later save wins for deletes too; the tombstone keeps it restorable.
    const ws = await mkdtemp(join(tmpdir(), "bridge-concurrent-update-"));
    await writeFile(join(ws, "keep.html"), "<keep>");
    await writeFile(join(ws, "shared.html"), "<before>");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);

    sb.fs.delete(join(ws, "shared.html"));
    await writeFile(join(ws, "shared.html"), "<other-chat-update>");
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(existsSync(join(ws, "shared.html"))).toBe(false);
    expect(result.completion).toBe("completed");
    expect(result.deletedPaths).toEqual(["shared.html"]);
    expect(result.overwrittenDeletedPaths).toEqual(["shared.html"]);
    expect(result.skipped.delete_failed).toBeUndefined();
  });

  test("a file and a folder another chat already deleted count as deleted, not as failures", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-already-deleted-host-");
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-already-deleted-sandbox-"));
    await writeFile(join(ws, "keep.html"), "<keep>");
    await writeFile(join(ws, "old-menu.html"), "<old menu>");
    await mkdir(join(ws, "images/archive"), { recursive: true });
    const sb = makeLocalSandbox();

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandboxRoot });
      // This chat deletes both; another chat already deleted both on the host.
      await rm(join(sandboxRoot, "old-menu.html"));
      await rm(join(sandboxRoot, "images"), { recursive: true });
      await rm(join(ws, "old-menu.html"));
      await rm(join(ws, "images"), { recursive: true });

      const result = await pullWorkspaceFromSandbox(sb, ws, {
        sandboxProjectRoot: sandboxRoot,
        allowHostDeletions: true,
        pushFailedPaths: pushed.failedPaths,
        pushDeletionBaseline: pushed.deletionBaseline,
      });

      expect(result.completion).toBe("completed");
      expect(result.skipped.delete_failed).toBeUndefined();
      expect(result.deletedPaths).toEqual([]);
      expect(result.overwrittenDeletedPaths).toBeUndefined();
      expect(await readFile(join(ws, "keep.html"), "utf-8")).toBe("<keep>");
    } finally {
      await rm(dirname(ws), { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("DO-confined pull mirrors regular edits and exact external provider state", async () => {
    // The runner re-roots ALL caller paths under /workspace. push wrote there;
    // pull must enumerate via cwd (re-rooted) and read via join(root, rel)
    // (re-rooted identically) — an absolute find arg would find nothing here.
    const ws = await makeCanonicalBridgeWorkspace("bridge-do-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sb = makeMemSandbox({}, confinedUnder("/workspace"));
    // Simulate the agent turn writing edits inside the confined workspace.
    await sb.writeFile(join(ws, "app/index.ts"), Buffer.from("export const x = 1\n"));
    await sb.writeFile(join(ws, "package.json"), Buffer.from("{}\n"));
    await sb.writeFile(join(ws, ".context/chat-a/somic-artifacts.json"), Buffer.from("{}\n"));
    await sb.writeFile(
      join(chatContextRoot, "somic-artifacts.json"),
      Buffer.from('{"preferredPath":"app/index.ts"}\n'),
    );
    await sb.writeFile(join(ws, ".git/config"), Buffer.from("never pull\n"));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
    });

    expect((await readFile(join(ws, "app", "index.ts"))).toString()).toBe("export const x = 1\n");
    expect((await readFile(join(ws, "package.json"))).toString()).toBe("{}\n");
    expect((await readFile(join(chatContextRoot, "somic-artifacts.json"))).toString()).toContain("preferredPath");
    expect((await readFile(join(ws, ".context", "chat-a", "somic-artifacts.json"))).toString()).toBe("{}\n");
    expect((await readFile(join(ws, ".git", "config"))).toString()).toBe("never pull\n");
    expect(result.count).toBe(5);
    expect(result.changedPaths).toEqual([
      ".context/chat-a/somic-artifacts.json",
      ".git/config",
      "app/index.ts",
      "package.json",
    ]);
  });

  test("empty-enumeration fail-safe: never wipes the host when a baseline file is still present", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-"));
    await writeFile(join(ws, "keep-a.html"), "<a>");
    await writeFile(join(ws, "keep-b.html"), "<b>");
    // A broken `find` (re-rooting/cwd bug) reports nothing while the files are
    // still in the sandbox: the per-file stat channel disagrees, so refuse.
    const sb = makeMemSandbox();
    sb.exists = async () => true;
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        "keep-a.html": "<a>",
        "keep-b.html": "<b>",
      }),
    });

    expect((await readFile(join(ws, "keep-a.html"))).toString()).toBe("<a>");
    expect((await readFile(join(ws, "keep-b.html"))).toString()).toBe("<b>");
    expect(result.completion).toBe("incomplete");
    expect(result.deleted).toBe(0);
    expect(result.skipped.delete_unsafe_empty_enumeration).toBe(1);
  });

  test("empty-enumeration fail-safe: an inconclusive stat refuses deletion", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-inconclusive-"));
    await writeFile(join(ws, "keep-a.html"), "<a>");
    const sb = makeMemSandbox();
    sb.exists = async () => {
      throw new Error("transport down");
    };
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ "keep-a.html": "<a>" }),
    });

    expect((await readFile(join(ws, "keep-a.html"))).toString()).toBe("<a>");
    expect(result.completion).toBe("incomplete");
    expect(result.deleted).toBe(0);
    expect(result.skipped.delete_unsafe_empty_enumeration).toBe(1);
  });

  test("empty-enumeration fail-safe: a present internal seed suppresses its deletion claim", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-seed-"));
    const rel = ".studio/refs/references/brief.pdf";
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), "trusted seed");
    const sb = makeMemSandbox();
    sb.exists = async (path) => path === join(ws, rel);

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ [rel]: "trusted seed" }),
    });

    expect(await readFile(join(ws, rel), "utf-8")).toBe("trusted seed");
    expect(result.deletedPaths).toEqual([]);
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.delete_unsafe_empty_enumeration).toBe(1);
  });

  test("empty-enumeration fail-safe: a present internal seed suppresses mixed project deletions", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-mixed-"));
    const regularRel = "index.html";
    const seedRel = ".studio/refs/references/brief.pdf";
    await writeFile(join(ws, regularRel), "<main>");
    await mkdir(dirname(join(ws, seedRel)), { recursive: true });
    await writeFile(join(ws, seedRel), "trusted seed");
    const sb = makeMemSandbox();
    sb.exists = async (path) => path === join(ws, seedRel);

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        [regularRel]: "<main>",
        [seedRel]: "trusted seed",
      }),
    });

    expect(await readFile(join(ws, regularRel), "utf-8")).toBe("<main>");
    expect(await readFile(join(ws, seedRel), "utf-8")).toBe("trusted seed");
    expect(result.deletedPaths).toEqual([]);
    expect(result.deleted).toBe(0);
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.delete_unsafe_empty_enumeration).toBe(1);
  });

  test("a project-owned dotfile manifest permits a confirmed regular deletion", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-regular-delete-"));
    const regularRel = "index.html";
    const seedRel = ".studio/refs/references/brief.pdf";
    await writeFile(join(ws, regularRel), "<main>");
    await mkdir(dirname(join(ws, seedRel)), { recursive: true });
    await writeFile(join(ws, seedRel), "trusted seed");
    const sb = makeMemSandbox({ [join(ws, seedRel)]: "trusted seed" });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        [regularRel]: "<main>",
        [seedRel]: "trusted seed",
      }),
    });

    await expect(readFile(join(ws, regularRel))).rejects.toThrow();
    expect(result.deletedPaths).toEqual([regularRel]);
    expect(result.completion).toBe("completed");
    expect(result.skipped.delete_empty_enumeration_confirmed).toBeUndefined();
    expect(result.skipped.delete_unsafe_empty_enumeration).toBeUndefined();
  });

  test("a regular manifest permits deletion of an absent .studio file", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-internal-delete-"));
    const regularRel = "index.html";
    const seedRel = ".studio/refs/references/brief.pdf";
    await writeFile(join(ws, regularRel), "<main>");
    await mkdir(dirname(join(ws, seedRel)), { recursive: true });
    await writeFile(join(ws, seedRel), "trusted seed");
    const sb = makeMemSandbox({ [join(ws, regularRel)]: "<main>" });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({
        [regularRel]: "<main>",
        [seedRel]: "trusted seed",
      }),
    });

    expect(await readFile(join(ws, regularRel), "utf-8")).toBe("<main>");
    await expect(readFile(join(ws, seedRel))).rejects.toThrow();
    expect(result.deletedPaths).toEqual([seedRel]);
    expect(result.deleted).toBe(1);
    expect(result.completion).toBe("completed");
    expect(result.skipped.delete_empty_enumeration_confirmed).toBeUndefined();
    expect(result.skipped.delete_unsafe_empty_enumeration).toBeUndefined();
  });

  test("empty enumeration permits deletion of an absent .studio file", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-emptyenum-seed-delete-"));
    const rel = ".studio/refs/references/brief.pdf";
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), "trusted seed");
    const sb = makeMemSandbox();

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushDeletionBaseline: makeDeletionBaseline({ [rel]: "trusted seed" }),
    });

    await expect(readFile(join(ws, rel))).rejects.toThrow();
    expect(result.deletedPaths).toEqual([rel]);
    expect(result.deleted).toBe(1);
    expect(result.completion).toBe("completed");
    expect(result.skipped.delete_empty_enumeration_confirmed).toBe(1);
    expect(result.skipped.delete_unsafe_empty_enumeration).toBeUndefined();
  });

  test("empty-enumeration fail-safe: active context refusal makes the pull incomplete", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-emptyenum-context-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const rel = ".codex/session.jsonl";
    await mkdir(dirname(join(chatContextRoot, rel)), { recursive: true });
    await writeFile(join(chatContextRoot, rel), "durable context");
    const sb = makeMemSandbox();

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
      pushDeletionBaseline: makeDeletionBaseline({}, { [rel]: "durable context" }),
    });

    expect(await readFile(join(chatContextRoot, rel), "utf-8")).toBe("durable context");
    expect(result.deleted).toBe(0);
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.delete_unsafe_empty_enumeration).toBe(1);
    expect(result.truncation).toMatchObject({
      kind: "structural",
      manifestComplete: true,
      deletionAuthorized: false,
    });
  });

  test("sole-file deletion proceeds when every baseline file is confirmed absent", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-solefile-"));
    await writeFile(join(ws, "sole.txt"), "only file");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);

    // The agent deletes the workspace's ONLY regular file: the enumeration is
    // legitimately empty and every baseline file stats absent in the sandbox.
    sb.fs.delete(join(ws, "sole.txt"));
    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    await expect(readFile(join(ws, "sole.txt"))).rejects.toThrow();
    expect(result.deletedPaths).toEqual(["sole.txt"]);
    expect(result.completion).toBe("completed");
    expect(result.skipped.delete_empty_enumeration_confirmed).toBe(1);
    expect(result.skipped.delete_unsafe_empty_enumeration).toBeUndefined();
  });

  test("project pull accepts formerly reserved dotfiles while active chat context stays external", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-dotpull-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    const sb = makeMemSandbox({
      [join(ws, "index.html")]: "<html>",
      [join(ws, ".env")]: "MODE=preview",
      [join(ws, "config/.npmrc")]: "registry=https://registry.npmjs.org",
      [join(ws, ".context/chat-a/workspace-seed.json")]: "{}",
      [join(ws, ".somic/workspace-apps.json")]: `{"apps":["forged"]}`,
      [join(ws, LEGACY_PROVIDER_STATE_ROOT, "claude", "forged.jsonl")]: "task-only state",
      [join(ws, ".claude/skills/evil/SKILL.md")]: "injected skill",
      [join(chatContextRoot, "workspace-seed.json")]: "{}",
      [join(chatContextRoot, ".codex/session.jsonl")]: "state",
    });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      chatContextRoot,
    });

    expect((await readFile(join(ws, "index.html"))).toString()).toBe("<html>");
    expect((await readFile(join(ws, ".env"))).toString()).toBe("MODE=preview");
    expect((await readFile(join(ws, "config/.npmrc"))).toString()).toBe("registry=https://registry.npmjs.org");
    expect((await readFile(join(chatContextRoot, "workspace-seed.json"))).toString()).toBe("{}");
    expect((await readFile(join(chatContextRoot, ".codex/session.jsonl"))).toString()).toBe("state");
    expect((await readFile(join(ws, ".context", "chat-a", "workspace-seed.json"))).toString()).toBe("{}");
    expect(await readFile(join(ws, ".somic", "workspace-apps.json"), "utf8")).toBe(`{"apps":["forged"]}`);
    expect(await readFile(join(ws, LEGACY_PROVIDER_STATE_ROOT, "claude", "forged.jsonl"), "utf8")).toBe(
      "task-only state",
    );
    expect((await readFile(join(ws, ".claude", "skills", "evil", "SKILL.md"))).toString()).toBe("injected skill");
    expect(result.count).toBe(9);
    expect(result.changedPaths).toContain(".somic/workspace-apps.json");
    expect(result.changedPaths).toContain(`${LEGACY_PROVIDER_STATE_ROOT}/claude/forged.jsonl`);
    expect(result.skipped.ignored).toBeUndefined();
  });

  test("fails closed before any host write for a legacy in-project context root", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-context-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "bridge-context-symlink-outside-"));
    await symlink(outside, join(ws, ".context"));
    const sb = makeMemSandbox({
      [join(ws, "safe.txt")]: "safe",
      [join(ws, ".context/chat-a/brief.md")]: "attacker",
    });

    await expect(
      pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: false,
        chatContextRoot: join(ws, ".context", "chat-a"),
      }),
    ).rejects.toThrow("chat context");

    await expect(readFile(join(ws, "safe.txt"))).rejects.toThrow();
    await expect(readFile(join(outside, "chat-a", "brief.md"))).rejects.toThrow();
  });

  test("partial pull provenance omits host-write failures so the next warm push repairs them", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-partial-provenance-"));
    const outside = await mkdtemp(join(tmpdir(), "bridge-partial-provenance-outside-"));
    await writeFile(join(ws, "a.txt"), "a");
    await mkdir(join(ws, "nested"));
    await writeFile(join(ws, "nested", "b.txt"), "b");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await rm(join(ws, "nested"), { recursive: true });
    await symlink(outside, join(ws, "nested"));

    const partial = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });
    expect(partial.failedPaths).toEqual([{ root: "project", path: "nested/b.txt", reason: "transfer_failed" }]);
    await unlink(join(ws, "nested"));
    await mkdir(join(ws, "nested"));
    await writeFile(join(ws, "nested", "b.txt"), "b");
    const repair = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(repair.count).toBe(1);
    expect(repair.skipped.digest_match).toBe(1);
  });

  test("enumeration failure leaves provenance untrusted so the next warm push is full", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-failed-provenance-"));
    await writeFile(join(ws, "brief.md"), "durable");
    const sb = makeMemSandbox();
    await pushWorkspaceToSandbox(sb, ws);
    await pullWorkspaceFromSandbox(sb, ws);
    const runCommandReal = sb.runCommand.bind(sb);
    sb.runCommand = async () => ({ exitCode: 1, stdout: "", stderr: "find failed" });

    await pullWorkspaceFromSandbox(sb, ws);
    sb.runCommand = runCommandReal;
    const repair = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(repair.count).toBe(1);
    expect(repair.skipped.digest_match).toBeUndefined();
  });

  test("a symlinked provenance directory is never followed or trusted", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-provenance-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "bridge-provenance-outside-"));
    await symlink(outside, join(ws, ".somic"));
    const content = "sandbox";
    const digest = createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(content).digest("hex");
    const outsideManifest = join(outside, "workspace-push-provenance.json");
    await writeFile(
      outsideManifest,
      `{"version":1,"digestAlgorithm":"sha256","files":[{"path":"brief.md","digest":"${digest}"}]}`,
    );
    const sb = makeMemSandbox({ [join(ws, "brief.md")]: content });

    await pullWorkspaceFromSandbox(sb, ws);
    const nextPush = await pushWorkspaceToSandbox(sb, ws, { incremental: true });

    expect(nextPush.count).toBe(1);
    expect(nextPush.skipped.digest_match).toBeUndefined();
    expect((await readFile(outsideManifest, "utf-8")).includes(digest)).toBe(true);
  });
});

describe("push-failure deletion guard", () => {
  test("recovery's own pull options complete a pull with nothing to withhold", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-options-complete-"));
    await writeFile(join(ws, "keep.txt"), "before");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);
    await saveWorkspacePushBaseline(sb, ws, null, pushed.deletionBaseline);
    sb.fs.set(join(ws, "keep.txt"), Buffer.from("after"));

    const options = await settlementRecoveryPullOptions(sb, ws, null, null);
    const result = await pullWorkspaceFromSandbox(sb, ws, options);

    expect(result.completion).toBe("completed");
    expect(await readFile(join(ws, "keep.txt"), "utf8")).toBe("after");
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: result,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [],
      projectFilesStatus: "completed",
      projectFiles: {
        projectId: "00000000-0000-0000-0000-000000000001",
        synced: 0,
        syncedPaths: [],
        confirmedPaths: [],
        deletedPaths: [],
        deletedFolderPaths: [],
        createdFolderPaths: [],
        skipped: {},
      },
    });
    expect(receipt.pull.manifestComplete).toBe(true);
    expect(receipt.stage).toBe("complete");
    await rm(ws, { recursive: true, force: true });
  });

  test("recovery's own pull options stay incomplete when withholding a baseline deletion", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-options-withheld-delete-"));
    await writeFile(join(ws, "gone.txt"), "before");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);
    await saveWorkspacePushBaseline(sb, ws, null, pushed.deletionBaseline);
    sb.fs.delete(join(ws, "gone.txt"));

    const options = await settlementRecoveryPullOptions(sb, ws, null, null);
    const result = await pullWorkspaceFromSandbox(sb, ws, options);

    expect(result.completion).toBe("incomplete");
    expect(await readFile(join(ws, "gone.txt"), "utf8")).toBe("before");
    await rm(ws, { recursive: true, force: true });
  });

  test("recovery stays incomplete when withholding an empty directory deletion", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-withheld-directory-"));
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-recovery-withheld-directory-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sb = { ...makeLocalSandbox(), pullScratchRoot: join(sandboxRoot, "scratch") };
    await mkdir(join(ws, "removed-empty-directory"));

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot });
      await saveWorkspacePushBaseline(sb, ws, null, pushed.deletionBaseline);
      await rm(join(sandboxProjectRoot, "removed-empty-directory"), { recursive: true });

      const options = await settlementRecoveryPullOptions(sb, ws, null, null, { sandboxProjectRoot });
      const result = await pullWorkspaceFromSandbox(sb, ws, options);

      expect(result.completion).toBe("incomplete");
      expect(result.deletedDirectoryPaths).toEqual([]);
      expect((await lstat(join(ws, "removed-empty-directory"))).isDirectory()).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("a withheld-deletion pull ignores a folder recreated on the host since the push", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-recreated-directory-"));
    const sandboxRoot = await mkdtemp(join(tmpdir(), "bridge-recovery-recreated-directory-sandbox-"));
    const sandboxProjectRoot = join(sandboxRoot, "project");
    const sb = { ...makeLocalSandbox(), pullScratchRoot: join(sandboxRoot, "scratch") };
    await mkdir(join(ws, "recreated"));

    try {
      const pushed = await pushWorkspaceToSandbox(sb, ws, { sandboxProjectRoot });
      await rm(join(sandboxProjectRoot, "recreated"), { recursive: true });
      // A different folder now sits at the path, so the live delete would keep it too.
      await rm(join(ws, "recreated"), { recursive: true });
      await mkdir(join(ws, "placeholder"));
      await mkdir(join(ws, "recreated"));

      const result = await pullWorkspaceFromSandbox(sb, ws, {
        allowHostDeletions: false,
        pushFailedPaths: pushed.failedPaths,
        pushDeletionBaseline: pushed.deletionBaseline,
        sandboxProjectRoot,
      });

      expect(result.completion).toBe("completed");
      expect((await lstat(join(ws, "recreated"))).isDirectory()).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("recovery completes when the sandbox has no host deletions to withhold", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-complete-"));
    await writeFile(join(ws, "keep.txt"), "before");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.fs.set(join(ws, "keep.txt"), Buffer.from("after"));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(result.completion).toBe("completed");
    expect(await readFile(join(ws, "keep.txt"), "utf8")).toBe("after");
    await rm(ws, { recursive: true, force: true });
  });

  test("recovery stays incomplete when it would withhold a host deletion", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-withheld-delete-"));
    await writeFile(join(ws, "gone.txt"), "before");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.fs.delete(join(ws, "gone.txt"));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(result.completion).toBe("incomplete");
    expect(await readFile(join(ws, "gone.txt"), "utf8")).toBe("before");
    await rm(ws, { recursive: true, force: true });
  });

  test("recovery remains incomplete without a push baseline", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-recovery-no-baseline-"));
    await writeFile(join(ws, "keep.txt"), "before");
    const sb = makeMemSandbox({ [join(ws, "keep.txt")]: "after" });

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect(result.completion).toBe("incomplete");
    expect(await readFile(join(ws, "keep.txt"), "utf8")).toBe("after");
    await rm(ws, { recursive: true, force: true });
  });

  test("recovery completes for a chat context with no context deletion", async () => {
    const ws = await makeCanonicalBridgeWorkspace("bridge-recovery-context-complete-");
    const chatContextRoot = await publishTestChatContext(ws, "chat-a");
    await writeFile(join(chatContextRoot, "session.jsonl"), "before");
    const sb = makeMemSandbox();
    const pushed = await pushWorkspaceToSandbox(sb, ws, { chatContextRoot });
    sb.fs.set(join(chatContextRoot, "session.jsonl"), Buffer.from("after"));

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      allowHostDeletions: false,
      chatContextRoot,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(result.completion).toBe("completed");
    expect(await readFile(join(chatContextRoot, "session.jsonl"), "utf8")).toBe("after");
    await rm(dirname(ws), { recursive: true, force: true });
  });

  test("push returns the rel paths that failed to transfer", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-failpaths-"));
    await writeFile(join(ws, "ok.html"), "<ok>");
    await writeFile(join(ws, "boom.html"), "<boom>");
    const sb = makeMemSandbox();
    const writeFileReal = sb.writeFile.bind(sb);
    sb.writeFile = async (p, c) => {
      if (p.endsWith("boom.html")) throw new Error("transport hiccup");
      await writeFileReal(p, c);
    };

    const result = await pushWorkspaceToSandbox(sb, ws);

    expect(result.count).toBe(1);
    expect(result.completion).toBe("incomplete");
    expect(result.skipped.transfer_failed).toBe(1);
    expect(result.failedPaths).toEqual([{ root: "project", path: "boom.html", reason: "transfer_failed" }]);
  });

  test("pull never deletes a host file whose push failed (absent from the sandbox ≠ agent deleted it)", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pushfail-"));
    await writeFile(join(ws, "kept.html"), "<kept>");
    await writeFile(join(ws, "unpushed.html"), "<precious>");
    // The push transferred kept.html but failed on unpushed.html — the sandbox
    // listing is non-empty, so the empty-enumeration fail-safe cannot help.
    const sb = makeMemSandbox({ [join(ws, "kept.html")]: "<kept>" });

    const result = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: [{ root: "project", path: "unpushed.html", reason: "transfer_failed" }],
      pushDeletionBaseline: makeDeletionBaseline({
        "kept.html": "<kept>",
        "unpushed.html": "<precious>",
      }),
    });

    expect((await readFile(join(ws, "unpushed.html"))).toString()).toBe("<precious>");
    expect(result.completion).toBe("incomplete");
    expect(result.deleted).toBe(0);
    expect(result.truncation).toMatchObject({
      kind: "transient",
      deletionAuthorized: false,
      transferFailed: 1,
    });
  });

  test("pull never writes a partial VM prefix over a path whose push failed", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pushfail-prefix-"));
    const durable = Buffer.from("durable host bytes must survive");
    await writeFile(join(ws, "big.bin"), durable);
    const sb = makeMemSandbox({ [join(ws, "big.bin")]: "partial VM prefix" });
    // The CI suite lanes run at LOG_LEVEL=error; the assertion is on a warn line.
    const restoreLogLevel = overrideLogLevelForTest("warn");
    const logs = captureStructuredLogs();
    let result: Awaited<ReturnType<typeof pullWorkspaceFromSandbox>>;
    try {
      result = await pullWorkspaceFromSandbox(sb, ws, {
        pushFailedPaths: [{ root: "project", path: "big.bin", reason: "transfer_failed" }],
        pushDeletionBaseline: makeDeletionBaseline({ "big.bin": durable.toString() }),
      });
    } finally {
      logs.restore();
      restoreLogLevel();
    }

    expect(await readFile(join(ws, "big.bin"))).toEqual(durable);
    expect(result.deletedPaths).toEqual([]);
    expect(result.changedPaths).toEqual([]);
    expect(result.truncation?.transferFailed).toBe(1);
    expect(logs.lines).toContainEqual(
      expect.objectContaining({ level: "warn", msg: "push-failed path not written back", path: "big.bin" }),
    );
  });

  test("a project push failure whose filename starts with chat-context stays protected on pull", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-pushfail-root-tag-"));
    const protectedName = "chat-context:precious.md";
    await writeFile(join(ws, "kept.html"), "<kept>");
    await writeFile(join(ws, protectedName), "<precious>");
    const sb = makeMemSandbox();
    const writeFileReal = sb.writeFile.bind(sb);
    sb.writeFile = async (path, content, mode) => {
      if (path.endsWith(protectedName)) throw new Error("transport hiccup");
      await writeFileReal(path, content, mode);
    };

    const pushed = await pushWorkspaceToSandbox(sb, ws);
    sb.writeFile = writeFileReal;
    const pulled = await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
    });

    expect((await readFile(join(ws, protectedName))).toString()).toBe("<precious>");
    expect(pulled.deleted).toBe(0);
  });

  test("allowHostDeletions:false skips the deletion pass entirely (push never ran)", async () => {
    const ws = await mkdtemp(join(tmpdir(), "bridge-nodel-"));
    await writeFile(join(ws, "seeded.html"), "<seeded>");
    const sb = makeMemSandbox({ [join(ws, "generated.html")]: "<gen>" });

    const result = await pullWorkspaceFromSandbox(sb, ws, { allowHostDeletions: false });

    expect((await readFile(join(ws, "seeded.html"))).toString()).toBe("<seeded>");
    expect((await readFile(join(ws, "generated.html"))).toString()).toBe("<gen>");
    expect(result.completion).toBe("incomplete");
    expect(result.deleted).toBe(0);
  });
});

describe("dual-root deletion safety", () => {
  test("deletion authority depends only on complete manifests for both roots", () => {
    expect(
      isWorkspaceBridgeDeletionSelectionComplete({
        projectManifestComplete: true,
        chatContextManifestComplete: true,
      }),
    ).toBe(true);
    expect(
      isWorkspaceBridgeDeletionSelectionComplete({
        projectManifestComplete: false,
        chatContextManifestComplete: true,
      }),
    ).toBe(false);
    expect(
      isWorkspaceBridgeDeletionSelectionComplete({
        projectManifestComplete: true,
        chatContextManifestComplete: false,
      }),
    ).toBe(false);
  });
});

describe("normalizeFindPath", () => {
  test("strips a leading ./ and normalizes separators", () => {
    expect(normalizeFindPath("./app/index.ts")).toBe("app/index.ts");
    expect(normalizeFindPath("plain.txt")).toBe("plain.txt");
    expect(normalizeFindPath("./nested/./a")).toBe("nested/./a");
  });
});

describe("computeHostDeletions", () => {
  test("deletes host files absent from the sandbox set", () => {
    const { toDelete, skippedTruncated } = computeHostDeletions({
      hostFiles: [
        { path: "keep.html", size: 10 },
        { path: "gone.html", size: 10 },
      ],
      sandboxRelPaths: ["keep.html"],
    });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toEqual(["gone.html"]);
  });

  test("keeps host files still present in the sandbox (and newly created ones)", () => {
    const { toDelete } = computeHostDeletions({
      hostFiles: [{ path: "a.html", size: 10 }],
      sandboxRelPaths: ["a.html", "created.html"],
    });
    expect(toDelete).toEqual([]);
  });

  test("never deletes an oversized host file (it was never pushable)", () => {
    const { toDelete, skippedTruncated } = computeHostDeletions({
      hostFiles: [{ path: "huge.bin", size: MAX_BRIDGE_FILE_BYTES + 1 }],
      sandboxRelPaths: [],
    });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toEqual([]);
  });

  test("uses the exact push baseline even when its file count exceeds the transfer cap", () => {
    const hostFiles = Array.from({ length: MAX_BRIDGE_FILES + 1 }, (_, i) => ({ path: `f${i}.txt`, size: 1 }));
    const { toDelete, skippedTruncated } = computeHostDeletions({ hostFiles, sandboxRelPaths: [] });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toHaveLength(MAX_BRIDGE_FILES + 1);
  });

  test("uses the exact push baseline even when its bytes exceed the transfer cap", () => {
    const hostFiles = Array.from(
      { length: Math.floor(MAX_BRIDGE_TOTAL_BYTES / MAX_BRIDGE_FILE_BYTES) + 1 },
      (_, index) => ({ path: `file-${index}.bin`, size: MAX_BRIDGE_FILE_BYTES }),
    );
    expect(hostFiles.reduce((n, f) => n + f.size, 0)).toBeGreaterThan(MAX_BRIDGE_TOTAL_BYTES);
    const { toDelete, skippedTruncated } = computeHostDeletions({ hostFiles, sandboxRelPaths: [] });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toEqual(hostFiles.map((file) => file.path));
  });

  test("excludes push-failed paths from an over-cap exact push baseline", () => {
    const hostFiles = Array.from({ length: MAX_BRIDGE_FILES + 1 }, (_, i) => ({ path: `f${i}.txt`, size: 1 }));
    const { toDelete, skippedTruncated } = computeHostDeletions({
      hostFiles,
      sandboxRelPaths: [],
      pushFailedRelPaths: ["f0.txt"],
    });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toHaveLength(MAX_BRIDGE_FILES);
    expect(toDelete).not.toContain("f0.txt");
  });

  test("excludes push-failed rel paths from deletion candidates", () => {
    const { toDelete, skippedTruncated } = computeHostDeletions({
      hostFiles: [
        { path: "unpushed.html", size: 10 },
        { path: "gone.html", size: 10 },
      ],
      sandboxRelPaths: ["still-there.html"],
      pushFailedRelPaths: ["unpushed.html"],
    });
    expect(skippedTruncated).toBe(false);
    expect(toDelete).toEqual(["gone.html"]);
  });

  test("includes user dot paths and ordinary dependencies as deletion candidates", () => {
    const { toDelete } = computeHostDeletions({
      hostFiles: [
        { path: ".git/config", size: 10 },
        { path: "node_modules/x.js", size: 10 },
        { path: "real.html", size: 10 },
      ],
      sandboxRelPaths: [],
    });
    expect(toDelete).toEqual([".git/config", "node_modules/x.js", "real.html"]);
  });

  test("project-owned dot-paths are ordinary deletion candidates", () => {
    const { toDelete } = computeHostDeletions({
      hostFiles: [
        { path: ".somic/workspace-apps.json", size: 10 },
        { path: "real.html", size: 10 },
      ],
      sandboxRelPaths: ["real.html"],
    });
    expect(toDelete).toEqual([".somic/workspace-apps.json"]);
  });
});

describe("crash recovery pull vs a sibling chat's save", () => {
  // Chat A pushes four files. While it runs, sibling chat B saves x.html and
  // y.html and deletes gone.html. A's agent edits a-work.txt and y.html and
  // creates a-new.txt; it never touches x.html or gone.html.
  async function setup() {
    const ws = await mkdtemp(join(tmpdir(), "recovery-baseline-"));
    await writeFile(join(ws, "x.html"), "v0");
    await writeFile(join(ws, "y.html"), "y0");
    await writeFile(join(ws, "gone.html"), "v0-gone");
    await writeFile(join(ws, "a-work.txt"), "pushed");
    const sb = makeMemSandbox();
    const pushed = await startSandboxWorkspaceSeed({
      sandbox: sb,
      workspaceDir: ws,
      options: {},
      restoreRequired: false,
      warmLeaseReused: false,
      marks: createTurnTimingMarks(),
    });
    sb.fs.set(join(ws, "a-work.txt"), Buffer.from("A's edit"));
    sb.fs.set(join(ws, "y.html"), Buffer.from("yA"));
    sb.fs.set(join(ws, "a-new.txt"), Buffer.from("A's new file"));
    await writeFile(join(ws, "x.html"), "B");
    await writeFile(join(ws, "y.html"), "yB");
    await rm(join(ws, "gone.html"));
    return { ws, sb, pushed };
  }
  const storedBaselinePaths = (sb: ReturnType<typeof makeMemSandbox>) =>
    [...sb.fs.keys()].filter((path) => basename(path).startsWith(".somic-push-baseline-"));

  test("the live pull keeps the sibling's save and deletion (push baseline in memory)", async () => {
    const { ws, sb, pushed } = await setup();
    await pullWorkspaceFromSandbox(sb, ws, {
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });
    expect(await readFile(join(ws, "x.html"), "utf-8")).toBe("B");
    expect(existsSync(join(ws, "gone.html"))).toBe(false);
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("A's edit");
    expect(await readFile(join(ws, "y.html"), "utf-8")).toBe("yA");
    await rm(ws, { recursive: true, force: true });
  });

  test("the recovery pull reads the seed's baseline back from the sandbox and does the same", async () => {
    const { ws, sb } = await setup();
    expect(storedBaselinePaths(sb)).toHaveLength(1);
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, digestsMustNotBeRead),
    );
    expect(await readFile(join(ws, "x.html"), "utf-8")).toBe("B");
    expect(existsSync(join(ws, "gone.html"))).toBe(false);
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("A's edit");
    expect(await readFile(join(ws, "a-new.txt"), "utf-8")).toBe("A's new file");
    expect(await readFile(join(ws, "y.html"), "utf-8")).toBe("yA");
    expect(pulled.changedPaths).toEqual(["a-new.txt", "a-work.txt", "y.html"]);
    // The later save wins, exactly like the live save.
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, recovery saves the agent's own edits and keeps a sibling's newer save", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    // Files holds every version the push could have sent, and B's saves.
    const files = filesHistory({
      "x.html": { pushable: ["v0", "B"] },
      "y.html": { pushable: ["y0", "yB"] },
      "a-work.txt": { pushable: ["pushed"] },
    });
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, files.load),
    );
    // Only paths the pull could replace are looked up: on the host and in the sandbox.
    expect(files.requested).toEqual([["a-work.txt", "x.html", "y.html"]]);
    // The sandbox still holds the pushed v0 the agent never touched: the
    // sibling's newer save stays, silently.
    expect(await readFile(join(ws, "x.html"), "utf-8")).toBe("B");
    // Bytes no pushable version had are the agent's own work and are saved.
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("A's edit");
    expect(await readFile(join(ws, "y.html"), "utf-8")).toBe("yA");
    expect(await readFile(join(ws, "a-new.txt"), "utf-8")).toBe("A's new file");
    expect(pulled.recoveredUnverifiedPaths).toEqual(["a-work.txt", "y.html"]);
    expect(pulled.staleBaseConflictPaths).toBeUndefined();
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, an agent's revert to an older version wins over the newer host copy", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    // a-work.txt was "first" (v1) long before this turn and "pushed" (v3) when
    // it started; the agent restored v1 on purpose.
    sb.fs.set(join(ws, "a-work.txt"), Buffer.from("first"));
    const files = filesHistory({ "a-work.txt": { pushable: ["pushed"], older: ["first"] } });
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, files.load),
    );
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("first");
    expect(pulled.recoveredUnverifiedPaths).toContain("a-work.txt");
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, a file Files never held keeps the host copy and is named", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    // big.bin is over the Files size cap (20 MB), so Files holds no version of
    // it; another chat saved a newer copy while this turn ran.
    const siblingBig = Buffer.alloc(21 * 1024 * 1024, 2);
    await writeFile(join(ws, "big.bin"), siblingBig);
    sb.fs.set(join(ws, "big.bin"), Buffer.alloc(21 * 1024 * 1024, 3));
    const files = filesHistory({ "a-work.txt": { pushable: ["pushed"] }, "x.html": { pushable: ["v0", "B"] } });
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, files.load),
    );
    expect((await readFile(join(ws, "big.bin"))).equals(siblingBig)).toBe(true);
    expect(pulled.recoveredKeptPaths).toEqual(["big.bin", "y.html"]);
    expect(pulled.recoveredUnverifiedPaths).toEqual(["a-work.txt"]);
    // No promise that a history holds what was never replaced.
    expect(buildWorkspaceRecoveredUnverifiedNotice(pulled.recoveredUnverifiedPaths)).not.toContain("big.bin");
    expect(buildWorkspaceRecoveredKeptNotice(pulled.recoveredKeptPaths)).toContain("`big.bin`");
    expect(pulled.failedPaths).toEqual([]);
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, a host copy that is no Files version is kept, not replaced", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    // y.html has history, but B's newer save on the host never became a Files
    // version: replacing it could not be undone from Files.
    const files = filesHistory({ "y.html": { pushable: ["y0"] }, "a-work.txt": { pushable: ["pushed"] } });
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, files.load),
    );
    expect(await readFile(join(ws, "y.html"), "utf-8")).toBe("yB");
    expect(pulled.recoveredKeptPaths).toContain("y.html");
    expect(pulled.recoveredUnverifiedPaths).toEqual(["a-work.txt"]);
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, a chat's own task tree is not judged against Files", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    const options = await settlementRecoveryPullOptions(sb, ws, null, null);
    expect(options.baselineLostHistory).toBeUndefined();
    const pulled = await pullWorkspaceFromSandbox(sb, ws, options);
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("A's edit");
    expect(pulled.recoveredKeptPaths).toBeUndefined();
    expect(pulled.recoveredUnverifiedPaths).toBeUndefined();
    await rm(ws, { recursive: true, force: true });
  });

  test("without a stored baseline, bytes another file once had never make the agent's edit look stale", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    // The agent changed a-work.txt to bytes only x.html ever had.
    sb.fs.set(join(ws, "a-work.txt"), Buffer.from("v0"));
    const files = filesHistory({ "x.html": { pushable: ["v0"] }, "a-work.txt": { pushable: ["pushed"] } });
    const pulled = await pullWorkspaceFromSandbox(
      sb,
      ws,
      await settlementRecoveryPullOptions(sb, ws, null, files.load),
    );
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("v0");
    expect(pulled.recoveredUnverifiedPaths).toContain("a-work.txt");
    await rm(ws, { recursive: true, force: true });
  });

  test("a recovery pull reads the turn's files at the sandbox's own paths, not the host's", () => {
    const task = "00000000-0000-4000-8000-0000000000d1";
    const session = "00000000-0000-4000-8000-0000000000d2";
    const project = "00000000-0000-4000-8000-0000000000d3";
    const sandbox = { workspaceRoot: "/vercel/sandbox" };
    // A chat's own tree (projectless, or a project without the shared workspace).
    expect(
      recoverySandboxRoots({
        sandbox,
        taskId: task,
        sessionId: session,
        projectId: project,
        workspaceDir: `/home/worker/artifacts/${task}`,
        chatContextRoot: null,
      }),
    ).toEqual({ sandboxProjectRoot: `/vercel/sandbox/artifacts/${task}` });
    // The project's shared tree with this chat's private context.
    expect(
      recoverySandboxRoots({
        sandbox,
        taskId: task,
        sessionId: session,
        projectId: project,
        workspaceDir: `/home/worker/artifacts/projects/${project}`,
        chatContextRoot: `/home/worker/artifacts/.somic-chat-contexts/${project}/chat-a`,
      }),
    ).toEqual({
      sandboxProjectRoot: `/vercel/sandbox/artifacts/projects/${project}`,
      sandboxChatContextRoot: `/vercel/sandbox/artifacts/.somic-chat-contexts/${project}/chat-a`,
    });
  });

  test("a baseline-less recovery reads Files history only for the project's shared tree, whatever the flag says", async () => {
    const project = "00000000-0000-4000-8000-0000000000c7";
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      },
    } as never;
    const turn = { sessionId: "00000000-0000-4000-8000-0000000000c8", turnId: "00000000-0000-4000-8000-0000000000c9" };
    // A task tree has no sibling chat: nothing to compare with, no query.
    expect(
      recoveryHistoryLoader({ pool, projectId: project, workspaceDir: "/w/artifacts/task-1", ...turn }),
    ).toBeNull();
    expect(recoveryHistoryLoader({ pool, projectId: null, workspaceDir: "/w/artifacts/task-1", ...turn })).toBeNull();
    expect(queries).toEqual([]);
    // The shared tree is compared with Files history even if the project's flag changed since.
    const sharedTree = `/w/artifacts/projects/${project}`;
    const load = recoveryHistoryLoader({ pool, projectId: project, workspaceDir: sharedTree, ...turn });
    expect(await load?.(["x.html"])).toEqual(new Map());
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.join("\n")).not.toContain("workspace_model_enabled");
  });

  test("without a stored baseline, a failed Files history lookup fails the pull before anything is written", async () => {
    const { ws, sb } = await setup();
    for (const path of storedBaselinePaths(sb)) sb.fs.delete(path);
    const project = "00000000-0000-4000-8000-0000000000c7";
    const load = recoveryHistoryLoader({
      pool: {
        query: async () => {
          throw new Error("database unavailable");
        },
      } as never,
      projectId: project,
      workspaceDir: `/w/artifacts/projects/${project}`,
      sessionId: "00000000-0000-4000-8000-0000000000c8",
      turnId: "00000000-0000-4000-8000-0000000000c9",
    });
    const options = await settlementRecoveryPullOptions(sb, ws, null, load);
    await expect(pullWorkspaceFromSandbox(sb, ws, options)).rejects.toBeInstanceOf(
      SettlementRecoveryHistoryUnavailableError,
    );
    expect(await readFile(join(ws, "x.html"), "utf-8")).toBe("B");
    expect(await readFile(join(ws, "y.html"), "utf-8")).toBe("yB");
    expect(await readFile(join(ws, "a-work.txt"), "utf-8")).toBe("pushed");
    expect(existsSync(join(ws, "a-new.txt"))).toBe(false);
    await rm(ws, { recursive: true, force: true });
  });

  test("a failed seed removes an earlier turn's baseline so recovery never reads a stale one", async () => {
    const { ws, sb } = await setup();
    expect(storedBaselinePaths(sb)).toHaveLength(1);
    await expect(
      startSandboxWorkspaceSeed({
        sandbox: sb,
        workspaceDir: ws,
        options: {},
        restoreRequired: false,
        warmLeaseReused: true,
        marks: createTurnTimingMarks(),
        dependencies: {
          pushWorkspace: async () => {
            throw new Error("push failed");
          },
        },
      }),
    ).rejects.toThrow("push failed");
    expect(storedBaselinePaths(sb)).toEqual([]);
    const { load } = filesHistory({});
    expect((await settlementRecoveryPullOptions(sb, ws, null, load)).baselineLostHistory).toBe(load);
    await rm(ws, { recursive: true, force: true });
  });
});
