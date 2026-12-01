import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION, PUBLISH_BUNDLE_MANIFEST_VERSION } from "../constants.ts";
import {
  activateFilesystemBundle,
  FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
  FILESYSTEM_PROOF_CONTENT_DIRECTORY,
  FILESYSTEM_PROOF_STATE_FILE,
  FILESYSTEM_PROOF_STATE_VERSION,
  type FilesystemProofActor,
  type FilesystemProofAuditEvent,
  type FilesystemProofOperationResult,
  readFilesystemProofState,
  rollbackFilesystemBundle,
} from "../filesystem-proof.ts";
import type { PublishBundleManifestInput } from "../manifest.ts";

const ACTOR: FilesystemProofActor = { kind: "runner", principal: "phase-0-proof" };
const SOURCE_SHA = "a".repeat(40);
const RUNNER_TIME = "2026-07-27T07:00:00.000Z";
const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface SourceBundle {
  root: string;
  manifest: PublishBundleManifestInput;
}

async function createTempDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempDirectories.push(root);
  return root;
}

async function createSourceBundle(bytesByPath: Record<string, string>): Promise<SourceBundle> {
  const root = await createTempDirectory("studio-filesystem-proof-source-");
  for (const [path, bytes] of Object.entries(bytesByPath)) {
    const absolutePath = join(root, path);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, bytes);
  }

  const files = Object.entries(bytesByPath).map(([path, bytes]) => {
    const extension = `.${path.split(".").at(-1)}` as keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION;
    const contentType = PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION[extension];
    if (!contentType) throw new Error(`Missing MIME mapping for ${path}`);
    const encoded = new TextEncoder().encode(bytes);
    return {
      path,
      content_type: contentType,
      size_bytes: encoded.byteLength,
      sha256: sha256(encoded),
    };
  });

  return {
    root,
    manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files },
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function requireSuccess(result: FilesystemProofOperationResult): Extract<FilesystemProofOperationResult, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected success, received ${result.error_code}`);
  return result;
}

function requireFailure(
  result: FilesystemProofOperationResult,
): Extract<FilesystemProofOperationResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected failure");
  return result;
}

function expectedEvent(
  sequence: number,
  result: FilesystemProofOperationResult,
  actor: FilesystemProofActor = ACTOR,
): FilesystemProofAuditEvent {
  return {
    sequence,
    action: result.action,
    actor,
    contract_version: result.contract_version,
    bundle_version: result.bundle_version,
    previous_bundle_id: result.previous_bundle_id,
    next_bundle_id: result.active_bundle_id,
    bundle_id: result.bundle_id,
    source_sha: result.source_sha,
    runner_time: result.runner_time,
    idempotency_key: result.idempotency_key,
    bundle_digest: result.bundle_digest,
    result: result.result,
    error_code: result.ok ? null : result.error_code,
  };
}

function activateInput(
  proofRoot: string,
  source: SourceBundle,
  idempotencyKey: string,
  expectedActiveBundleId: string | null,
) {
  return {
    proofRoot,
    sourceRoot: source.root,
    manifest: source.manifest,
    expectedActiveBundleId,
    actor: ACTOR,
    sourceSha: SOURCE_SHA,
    runnerTime: RUNNER_TIME,
    idempotencyKey,
  };
}

function rollbackInput(
  proofRoot: string,
  targetBundleId: string,
  idempotencyKey: string,
  expectedActiveBundleId: string | null,
) {
  return {
    proofRoot,
    targetBundleId,
    expectedActiveBundleId,
    actor: ACTOR,
    sourceSha: SOURCE_SHA,
    runnerTime: RUNNER_TIME,
    idempotencyKey,
  };
}

describe("filesystem publish-bundle proof", () => {
  test("activates two complete bundles and preserves content-addressed bytes after source mutation", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-state-");
    const firstSource = await createSourceBundle({
      "index.html": "<h1>first</h1>",
      "assets/site.css": "body { color: black; }",
    });
    const secondSource = await createSourceBundle({
      "index.html": "<h1>second</h1>",
      "assets/site.css": "body { color: blue; }",
    });

    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "activate-first", null)),
    );
    await writeFile(join(firstSource.root, "index.html"), "<h1>mutated source</h1>");
    const immutableFirst = await readFile(
      join(
        proofRoot,
        FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
        first.bundle_id,
        FILESYSTEM_PROOF_CONTENT_DIRECTORY,
        "index.html",
      ),
      "utf8",
    );
    expect(immutableFirst).toBe("<h1>first</h1>");

    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "activate-second", first.active_bundle_id)),
    );

    expect(first.bundle_id).not.toBe(second.bundle_id);
    const state = await readFilesystemProofState(proofRoot);
    expect(state.state_version).toBe(FILESYSTEM_PROOF_STATE_VERSION);
    expect(state.active_bundle_id).toBe(second.bundle_id);
    expect(state.audit_events).toEqual([expectedEvent(1, first), expectedEvent(2, second)]);
  });

  test("rejects bad path, MIME, size, and hash through the merged manifest validator", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-validation-");
    const source = await createSourceBundle({ "index.html": "<h1>valid</h1>" });
    const manifestFile = source.manifest.files[0];
    if (!manifestFile) throw new Error("Expected a manifest file");
    const cases = [
      {
        key: "bad-path",
        manifest: { ...source.manifest, files: [{ ...manifestFile, path: "../index.html" }] },
        validatorCode: "MANIFEST_FILE_PATH_TRAVERSAL",
      },
      {
        key: "bad-mime",
        manifest: { ...source.manifest, files: [{ ...manifestFile, content_type: "text/plain" }] },
        validatorCode: "MANIFEST_FILE_MIME_MISMATCH",
      },
      {
        key: "bad-size",
        manifest: {
          ...source.manifest,
          files: [{ ...manifestFile, size_bytes: manifestFile.size_bytes + 1 }],
        },
        validatorCode: "BUNDLE_FILE_SIZE_MISMATCH",
      },
      {
        key: "bad-hash",
        manifest: { ...source.manifest, files: [{ ...manifestFile, sha256: "0".repeat(64) }] },
        validatorCode: "BUNDLE_FILE_HASH_MISMATCH",
      },
    ] as const;
    const results: FilesystemProofOperationResult[] = [];

    for (const candidate of cases) {
      const result = requireFailure(
        await activateFilesystemBundle({
          ...activateInput(proofRoot, source, candidate.key, null),
          manifest: candidate.manifest,
        }),
      );
      expect(result.error_code).toBe("BUNDLE_VALIDATION_FAILED");
      expect(result.validation_errors.some((error) => error.code === candidate.validatorCode)).toBe(true);
      expect(result.active_bundle_id).toBeNull();
      results.push(result);
    }

    const state = await readFilesystemProofState(proofRoot);
    expect(state.active_bundle_id).toBeNull();
    expect(state.audit_events).toEqual(results.map((result, index) => expectedEvent(index + 1, result)));
  });

  test("partial-copy and pre-state-commit failures preserve the active bundle and record one atomic failure state", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-faults-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>active</h1>" });
    const nextSource = await createSourceBundle({
      "index.html": "<h1>next</h1>",
      "assets/site.css": "body { color: green; }",
    });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "activate-base", null)),
    );

    const partial = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, nextSource, "partial-copy", first.bundle_id), {
        failAfterCopiedFiles: 1,
      }),
    );
    expect(partial.error_code).toBe("INJECTED_PARTIAL_COPY_FAILURE");
    expect(partial.active_bundle_id).toBe(first.bundle_id);

    const preCommit = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, nextSource, "pre-commit", first.bundle_id), {
        failBeforeStateCommit: true,
      }),
    );
    expect(preCommit.error_code).toBe("INJECTED_PRE_STATE_COMMIT_FAILURE");
    expect(preCommit.active_bundle_id).toBe(first.bundle_id);

    const state = await readFilesystemProofState(proofRoot);
    expect(state.active_bundle_id).toBe(first.bundle_id);
    expect(state.audit_events).toEqual([
      expectedEvent(1, first),
      expectedEvent(2, partial),
      expectedEvent(3, preCommit),
    ]);
    const proofEntries = await readdir(proofRoot);
    expect(proofEntries).toContain(FILESYSTEM_PROOF_STATE_FILE);
    expect(
      proofEntries.filter((name) => name.startsWith(`.${FILESYSTEM_PROOF_STATE_FILE}-`) && name.endsWith(".tmp")),
    ).toEqual([]);
  });

  test("replays the original result once and conflicts on the same key with a different digest", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-idempotency-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>first</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const input = activateInput(proofRoot, firstSource, "stable-key", null);

    const first = requireSuccess(await activateFilesystemBundle(input));
    const replay = await activateFilesystemBundle(input);
    expect(replay).toEqual(first);

    const conflict = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "stable-key", first.bundle_id)),
    );
    expect(conflict.error_code).toBe("IDEMPOTENCY_CONFLICT");
    expect(conflict.active_bundle_id).toBe(first.bundle_id);

    const state = await readFilesystemProofState(proofRoot);
    expect(Object.keys(state.idempotency_results)).toEqual(["stable-key"]);
    expect(state.idempotency_results["stable-key"]).toEqual(first);
    expect(state.audit_events).toEqual([expectedEvent(1, first), expectedEvent(2, conflict)]);
  });

  test("replays a successful activation after its mutable source is changed or deleted", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-replay-source-");
    const source = await createSourceBundle({ "index.html": "<h1>original</h1>" });
    const input = activateInput(proofRoot, source, "source-independent-replay", null);

    const first = requireSuccess(await activateFilesystemBundle(input));
    await writeFile(join(source.root, "index.html"), "<h1>changed</h1>");
    expect(await activateFilesystemBundle(input)).toEqual(first);
    await unlink(join(source.root, "index.html"));
    expect(await activateFilesystemBundle(input)).toEqual(first);

    const state = await readFilesystemProofState(proofRoot);
    expect(state.audit_events).toEqual([expectedEvent(1, first)]);
  });

  test("rejects a cross-root state symlink before replay or local bundle writes", async () => {
    const externalProofRoot = await createTempDirectory("studio-filesystem-proof-state-external-");
    const proofRoot = await createTempDirectory("studio-filesystem-proof-state-symlink-");
    const source = await createSourceBundle({ "index.html": "<h1>external state</h1>" });
    const input = activateInput(externalProofRoot, source, "cross-root-replay", null);
    const external = requireSuccess(await activateFilesystemBundle(input));
    const externalState = await readFilesystemProofState(externalProofRoot);
    const statePath = join(proofRoot, FILESYSTEM_PROOF_STATE_FILE);
    await symlink(join(externalProofRoot, FILESYSTEM_PROOF_STATE_FILE), statePath);

    await expect(
      activateFilesystemBundle({
        ...input,
        proofRoot,
      }),
    ).rejects.toThrow("FILESYSTEM_PROOF_STATE_INVALID");
    expect((await lstat(statePath)).isSymbolicLink()).toBe(true);
    expect(await readdir(proofRoot)).toEqual([FILESYSTEM_PROOF_STATE_FILE]);
    expect(await readFilesystemProofState(externalProofRoot)).toEqual(externalState);
    expect(externalState.active_bundle_id).toBe(external.bundle_id);

    await rm(statePath);
    await mkdir(statePath);
    await expect(readFilesystemProofState(proofRoot)).rejects.toThrow("FILESYSTEM_PROOF_STATE_INVALID");
  });

  test("revalidates local immutable bytes before replaying a successful activation", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-replay-bundle-");
    const source = await createSourceBundle({ "index.html": "<h1>local replay</h1>" });
    const input = activateInput(proofRoot, source, "local-bundle-replay", null);
    const first = requireSuccess(await activateFilesystemBundle(input));
    await rm(join(proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY, first.bundle_id), {
      recursive: true,
    });

    const replay = requireFailure(await activateFilesystemBundle(input));
    expect(replay.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(replay.active_bundle_id).toBe(first.bundle_id);
    expect(await readdir(join(proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY))).toEqual([]);
  });

  test("rejects malformed operation metadata before bundle or state writes", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-input-boundary-");
    const source = await createSourceBundle({ "index.html": "<h1>boundary input</h1>" });
    const valid = activateInput(proofRoot, source, "metadata-boundary", null);
    const malformedInputs = [
      { ...valid, proofRoot: 42 },
      { ...valid, sourceRoot: null },
      { ...valid, actor: null },
      { ...valid, actor: { kind: "runner", principal: 42 } },
      { ...valid, actor: { kind: "runner", principal: "runner", extra: true } },
      { ...valid, actor: { kind: 42, principal: "runner" } },
      { ...valid, sourceSha: 1234567 },
      { ...valid, runnerTime: null },
      { ...valid, idempotencyKey: 42 },
      { ...valid, expectedActiveBundleId: 1234567 },
    ];

    for (const malformed of malformedInputs) {
      await expect(
        activateFilesystemBundle(malformed as unknown as Parameters<typeof activateFilesystemBundle>[0]),
      ).rejects.toThrow("FILESYSTEM_PROOF_INPUT_INVALID");
      expect(await readdir(proofRoot)).toEqual([]);
    }
  });

  test("replays the original stored failure after its mutable source is deleted", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-replay-failure-");
    const source = await createSourceBundle({
      "index.html": "<h1>partial</h1>",
      "assets/site.css": "body { color: red; }",
    });
    const input = activateInput(proofRoot, source, "stable-failure", null);

    const first = requireFailure(await activateFilesystemBundle(input, { failAfterCopiedFiles: 1 }));
    expect(first.error_code).toBe("INJECTED_PARTIAL_COPY_FAILURE");
    await rm(source.root, { recursive: true });
    expect(await activateFilesystemBundle(input)).toEqual(first);

    const state = await readFilesystemProofState(proofRoot);
    expect(state.audit_events).toEqual([expectedEvent(1, first)]);
  });

  test("accepts prototype-shaped idempotency keys as ordinary own keys", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-prototype-keys-");
    const source = await createSourceBundle({ "index.html": "<h1>safe key</h1>" });
    let expectedActiveBundleId: string | null = null;

    for (const idempotencyKey of ["toString", "__proto__", "constructor"]) {
      const result = requireSuccess(
        await activateFilesystemBundle(activateInput(proofRoot, source, idempotencyKey, expectedActiveBundleId)),
      );
      expectedActiveBundleId = result.bundle_id;
    }

    const state = await readFilesystemProofState(proofRoot);
    expect(Object.keys(state.idempotency_results).sort()).toEqual(["__proto__", "constructor", "toString"]);
    expect(state.audit_events).toHaveLength(3);
  });

  test("serializes concurrent attempts so a stale expected-active attempt cannot replace the winner", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-concurrency-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>winner</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>stale</h1>" });
    let releaseFirst!: () => void;
    let markFirstReady!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      markFirstReady = resolve;
    });
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = activateFilesystemBundle(activateInput(proofRoot, firstSource, "concurrent-winner", null), {
      beforeStateCommit: async () => {
        markFirstReady();
        await firstRelease;
      },
    });
    await firstReady;
    const stalePromise = activateFilesystemBundle(activateInput(proofRoot, secondSource, "concurrent-stale", null));
    releaseFirst();

    const winner = requireSuccess(await firstPromise);
    const stale = requireFailure(await stalePromise);
    expect(stale.error_code).toBe("EXPECTED_ACTIVE_BUNDLE_CONFLICT");
    expect(stale.active_bundle_id).toBe(winner.bundle_id);

    const state = await readFilesystemProofState(proofRoot);
    expect(state.active_bundle_id).toBe(winner.bundle_id);
    expect(state.audit_events).toEqual([expectedEvent(1, winner), expectedEvent(2, stale)]);
  });

  test("serializes concurrent attempts addressed through real and symlink-alias proof roots", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-alias-target-");
    const aliasParent = await createTempDirectory("studio-filesystem-proof-alias-parent-");
    const proofRootAlias = join(aliasParent, "proof-alias");
    await symlink(proofRoot, proofRootAlias, "dir");
    const firstSource = await createSourceBundle({ "index.html": "<h1>winner</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>stale</h1>" });
    let releaseFirst!: () => void;
    let markFirstReady!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      markFirstReady = resolve;
    });
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = activateFilesystemBundle(activateInput(proofRoot, firstSource, "alias-winner", null), {
      beforeStateCommit: async () => {
        markFirstReady();
        await firstRelease;
      },
    });
    await firstReady;
    const stalePromise = activateFilesystemBundle(activateInput(proofRootAlias, secondSource, "alias-stale", null));
    releaseFirst();

    const winner = requireSuccess(await firstPromise);
    const stale = requireFailure(await stalePromise);
    expect(stale.error_code).toBe("EXPECTED_ACTIVE_BUNDLE_CONFLICT");
    expect(stale.active_bundle_id).toBe(winner.bundle_id);

    const state = await readFilesystemProofState(proofRoot);
    expect(state.audit_events).toEqual([expectedEvent(1, winner), expectedEvent(2, stale)]);
  });

  test("rejects an aliased bundles directory before activation writes outside the proof root", async () => {
    const externalProofRoot = await createTempDirectory("studio-filesystem-proof-external-");
    const externalSource = await createSourceBundle({ "index.html": "<h1>external</h1>" });
    const external = requireSuccess(
      await activateFilesystemBundle(activateInput(externalProofRoot, externalSource, "external-base", null)),
    );
    const externalBundlesRoot = join(externalProofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
    const entriesBefore = await readdir(externalBundlesRoot);
    const externalBytesBefore = await readFile(
      join(externalBundlesRoot, external.bundle_id, FILESYSTEM_PROOF_CONTENT_DIRECTORY, "index.html"),
      "utf8",
    );

    const proofRoot = await createTempDirectory("studio-filesystem-proof-aliased-bundles-");
    await symlink(externalBundlesRoot, join(proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY), "dir");
    const source = await createSourceBundle({ "index.html": "<h1>must stay local</h1>" });
    const result = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, source, "reject-aliased-bundles", null)),
    );

    expect(result.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(result.active_bundle_id).toBeNull();
    expect(await readdir(externalBundlesRoot)).toEqual(entriesBefore);
    expect(
      await readFile(
        join(externalBundlesRoot, external.bundle_id, FILESYSTEM_PROOF_CONTENT_DIRECTORY, "index.html"),
        "utf8",
      ),
    ).toBe(externalBytesBefore);
  });

  test("rejects aliased and non-directory bundle storage before rollback reads a target", async () => {
    const externalProofRoot = await createTempDirectory("studio-filesystem-proof-rollback-external-");
    const source = await createSourceBundle({ "index.html": "<h1>external rollback target</h1>" });
    const external = requireSuccess(
      await activateFilesystemBundle(activateInput(externalProofRoot, source, "external-rollback-base", null)),
    );
    const externalBundlesRoot = join(externalProofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
    const entriesBefore = await readdir(externalBundlesRoot);

    const aliasedProofRoot = await createTempDirectory("studio-filesystem-proof-rollback-alias-");
    await symlink(externalBundlesRoot, join(aliasedProofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY), "dir");
    const aliased = requireFailure(
      await rollbackFilesystemBundle(
        rollbackInput(aliasedProofRoot, external.bundle_id, "reject-aliased-rollback", null),
      ),
    );
    expect(aliased.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(aliased.active_bundle_id).toBeNull();
    expect(await readdir(externalBundlesRoot)).toEqual(entriesBefore);

    const fileProofRoot = await createTempDirectory("studio-filesystem-proof-rollback-file-");
    const bundlesPath = join(fileProofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
    await writeFile(bundlesPath, "not a directory");
    const wrongType = requireFailure(
      await rollbackFilesystemBundle(rollbackInput(fileProofRoot, external.bundle_id, "reject-file-rollback", null)),
    );
    expect(wrongType.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(await readFile(bundlesPath, "utf8")).toBe("not a directory");
  });

  test("rejects non-directory bundle storage before activation replaces or writes through it", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-activation-file-");
    const bundlesPath = join(proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
    await writeFile(bundlesPath, "reserved path");
    const source = await createSourceBundle({ "index.html": "<h1>must not activate</h1>" });

    const result = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, source, "reject-file-activation", null)),
    );

    expect(result.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(result.active_bundle_id).toBeNull();
    expect(await readFile(bundlesPath, "utf8")).toBe("reserved path");
  });

  test("rejects relationally impossible persisted state", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-corruption-");
    const source = await createSourceBundle({ "index.html": "<h1>valid state</h1>" });
    const success = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, source, "valid-success", null)),
    );
    const statePath = join(proofRoot, FILESYSTEM_PROOF_STATE_FILE);
    const validState = await readFilesystemProofState(proofRoot);
    const otherBundleId = "b".repeat(64);
    const corruptions = [
      {
        ...validState,
        active_bundle_id: otherBundleId,
      },
      {
        ...validState,
        active_bundle_id: success.bundle_id,
        audit_events: [],
        idempotency_results: {},
      },
      {
        ...validState,
        idempotency_results: {
          ...validState.idempotency_results,
          "valid-success": {
            ...success,
            bundle_digest: otherBundleId,
          },
        },
      },
      {
        ...validState,
        idempotency_results: {
          "": {
            ...success,
            idempotency_key: "",
          },
        },
        audit_events: validState.audit_events.map((event) => ({
          ...event,
          idempotency_key: "",
        })),
      },
      {
        ...validState,
        idempotency_results: {
          "valid-success": {
            ...success,
            runner_time: "",
          },
        },
        audit_events: validState.audit_events.map((event) => ({
          ...event,
          runner_time: "",
        })),
      },
    ];

    for (const corrupted of corruptions) {
      await writeFile(statePath, `${JSON.stringify(corrupted, null, 2)}\n`);
      await expect(readFilesystemProofState(proofRoot)).rejects.toThrow("FILESYSTEM_PROOF_STATE_INVALID");
    }

    await writeFile(statePath, `${JSON.stringify(validState, null, 2)}\n`);
    const conflict = requireFailure(
      await activateFilesystemBundle(activateInput(proofRoot, source, "stored-failure", null)),
    );
    const stateWithFailure = await readFilesystemProofState(proofRoot);
    const corruptedFailure = {
      ...stateWithFailure,
      idempotency_results: {
        ...stateWithFailure.idempotency_results,
        "stored-failure": {
          ...conflict,
          active_bundle_id: otherBundleId,
        },
      },
    };
    await writeFile(statePath, `${JSON.stringify(corruptedFailure, null, 2)}\n`);
    await expect(readFilesystemProofState(proofRoot)).rejects.toThrow("FILESYSTEM_PROOF_STATE_INVALID");

    const corruptedFailureEvent = {
      ...stateWithFailure,
      active_bundle_id: otherBundleId,
      audit_events: stateWithFailure.audit_events.map((event, index) =>
        index === stateWithFailure.audit_events.length - 1 ? { ...event, next_bundle_id: otherBundleId } : event,
      ),
    };
    await writeFile(statePath, `${JSON.stringify(corruptedFailureEvent, null, 2)}\n`);
    await expect(readFilesystemProofState(proofRoot)).rejects.toThrow("FILESYSTEM_PROOF_STATE_INVALID");
  });

  test("returns named state-commit failures without changing or disclosing the prior state path", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-state-commit-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>active</h1>" });
    const nextSource = await createSourceBundle({ "index.html": "<h1>next</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "state-base", null)),
    );
    const priorState = await readFilesystemProofState(proofRoot);

    for (const [idempotencyKey, fault] of [
      ["state-write-failure", { failStateWrite: true }],
      ["state-rename-failure", { failStateRename: true }],
    ] as const) {
      const result = requireFailure(
        await activateFilesystemBundle(
          activateInput(proofRoot, nextSource, idempotencyKey, first.active_bundle_id),
          fault,
        ),
      );
      expect(result.error_code).toBe("STATE_COMMIT_FAILED");
      expect(JSON.stringify(result)).not.toContain(proofRoot);
      expect(await readFilesystemProofState(proofRoot)).toEqual(priorState);
    }

    const proofEntries = await readdir(proofRoot);
    expect(
      proofEntries.filter((name) => name.startsWith(`.${FILESYSTEM_PROOF_STATE_FILE}-`) && name.endsWith(".tmp")),
    ).toEqual([]);
  });

  test("records a stale rollback conflict without replacing the active bundle", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-rollback-conflict-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>first</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "conflict-first", null)),
    );
    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "conflict-second", first.bundle_id)),
    );
    const input = rollbackInput(proofRoot, first.bundle_id, "rollback-stale-active", first.bundle_id);

    const conflict = requireFailure(await rollbackFilesystemBundle(input));

    expect(conflict.error_code).toBe("EXPECTED_ACTIVE_BUNDLE_CONFLICT");
    expect(conflict.result).toBe("conflict");
    expect(conflict.active_bundle_id).toBe(second.bundle_id);
    const state = await readFilesystemProofState(proofRoot);
    expect(state.active_bundle_id).toBe(second.bundle_id);
    expect(state.idempotency_results["rollback-stale-active"]).toEqual(conflict);
    expect(state.audit_events).toEqual([expectedEvent(1, first), expectedEvent(2, second), expectedEvent(3, conflict)]);
    expect(await rollbackFilesystemBundle(input)).toEqual(conflict);
    expect(await readFilesystemProofState(proofRoot)).toEqual(state);
  });

  test("records a rollback failure before state commit without replacing the active bundle", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-rollback-pre-commit-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>first</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "pre-commit-first", null)),
    );
    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "pre-commit-second", first.bundle_id)),
    );

    const failure = requireFailure(
      await rollbackFilesystemBundle(
        rollbackInput(proofRoot, first.bundle_id, "rollback-pre-commit", second.bundle_id),
        { failBeforeStateCommit: true },
      ),
    );

    expect(failure.error_code).toBe("INJECTED_PRE_STATE_COMMIT_FAILURE");
    expect(failure.active_bundle_id).toBe(second.bundle_id);
    const state = await readFilesystemProofState(proofRoot);
    expect(state.active_bundle_id).toBe(second.bundle_id);
    expect(state.idempotency_results["rollback-pre-commit"]).toEqual(failure);
    expect(state.audit_events).toEqual([expectedEvent(1, first), expectedEvent(2, second), expectedEvent(3, failure)]);
  });

  test("preserves rollback state and audit when the state write fails", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-rollback-state-write-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>first</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "write-first", null)),
    );
    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "write-second", first.bundle_id)),
    );
    const priorState = await readFilesystemProofState(proofRoot);

    const failure = requireFailure(
      await rollbackFilesystemBundle(
        rollbackInput(proofRoot, first.bundle_id, "rollback-state-write", second.bundle_id),
        { failStateWrite: true },
      ),
    );

    expect(failure.error_code).toBe("STATE_COMMIT_FAILED");
    expect(failure.active_bundle_id).toBe(second.bundle_id);
    expect(await readFilesystemProofState(proofRoot)).toEqual(priorState);
    expect(priorState.idempotency_results["rollback-state-write"]).toBeUndefined();
    expect(
      (await readdir(proofRoot)).filter(
        (name) => name.startsWith(`.${FILESYSTEM_PROOF_STATE_FILE}-`) && name.endsWith(".tmp"),
      ),
    ).toEqual([]);
  });

  test("preserves rollback state and audit when the state rename fails", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-rollback-state-rename-");
    const firstSource = await createSourceBundle({ "index.html": "<h1>first</h1>" });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "rename-first", null)),
    );
    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "rename-second", first.bundle_id)),
    );
    const priorState = await readFilesystemProofState(proofRoot);

    const failure = requireFailure(
      await rollbackFilesystemBundle(
        rollbackInput(proofRoot, first.bundle_id, "rollback-state-rename", second.bundle_id),
        { failStateRename: true },
      ),
    );

    expect(failure.error_code).toBe("STATE_COMMIT_FAILED");
    expect(failure.active_bundle_id).toBe(second.bundle_id);
    expect(await readFilesystemProofState(proofRoot)).toEqual(priorState);
    expect(priorState.idempotency_results["rollback-state-rename"]).toBeUndefined();
    expect(
      (await readdir(proofRoot)).filter(
        (name) => name.startsWith(`.${FILESYSTEM_PROOF_STATE_FILE}-`) && name.endsWith(".tmp"),
      ),
    ).toEqual([]);
  });

  test("rolls back only to a complete revalidated immutable bundle and preserves active on incomplete or corrupted targets", async () => {
    const proofRoot = await createTempDirectory("studio-filesystem-proof-rollback-");
    const firstSource = await createSourceBundle({
      "index.html": "<h1>first</h1>",
      "assets/site.css": "body { color: black; }",
    });
    const secondSource = await createSourceBundle({ "index.html": "<h1>second</h1>" });
    const thirdSource = await createSourceBundle({ "index.html": "<h1>third</h1>" });
    const first = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, firstSource, "activate-one", null)),
    );
    const second = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "activate-two", first.bundle_id)),
    );
    const completeRollbackInput = rollbackInput(proofRoot, first.bundle_id, "rollback-complete", second.bundle_id);
    const rollbackSuccess = requireSuccess(await rollbackFilesystemBundle(completeRollbackInput));
    expect(rollbackSuccess.active_bundle_id).toBe(first.bundle_id);
    expect(await rollbackFilesystemBundle(completeRollbackInput)).toEqual(rollbackSuccess);

    const secondAgain = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, secondSource, "activate-two-again", first.bundle_id)),
    );
    await unlink(
      join(
        proofRoot,
        FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
        first.bundle_id,
        FILESYSTEM_PROOF_CONTENT_DIRECTORY,
        "assets/site.css",
      ),
    );
    const incomplete = requireFailure(
      await rollbackFilesystemBundle(
        rollbackInput(proofRoot, first.bundle_id, "rollback-incomplete", secondAgain.bundle_id),
      ),
    );
    expect(incomplete.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(incomplete.active_bundle_id).toBe(secondAgain.bundle_id);

    const third = requireSuccess(
      await activateFilesystemBundle(activateInput(proofRoot, thirdSource, "activate-three", secondAgain.bundle_id)),
    );
    await writeFile(
      join(
        proofRoot,
        FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
        second.bundle_id,
        FILESYSTEM_PROOF_CONTENT_DIRECTORY,
        "index.html",
      ),
      "<h1>corrupted</h1>",
    );
    const corrupted = requireFailure(
      await rollbackFilesystemBundle(rollbackInput(proofRoot, second.bundle_id, "rollback-corrupted", third.bundle_id)),
    );
    expect(corrupted.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(corrupted.active_bundle_id).toBe(third.bundle_id);

    const invalidTarget = requireFailure(
      await rollbackFilesystemBundle(rollbackInput(proofRoot, "../escape", "rollback-invalid", third.bundle_id)),
    );
    expect(invalidTarget.error_code).toBe("IMMUTABLE_BUNDLE_INVALID");
    expect(invalidTarget.bundle_id).toBeNull();
    expect(invalidTarget.bundle_digest).toBeNull();
    expect(invalidTarget.active_bundle_id).toBe(third.bundle_id);

    const state = await readFilesystemProofState(proofRoot);
    const results = [first, second, rollbackSuccess, secondAgain, incomplete, third, corrupted, invalidTarget];
    expect(state.active_bundle_id).toBe(third.bundle_id);
    expect(state.audit_events).toEqual(results.map((result, index) => expectedEvent(index + 1, result)));
  });
});
