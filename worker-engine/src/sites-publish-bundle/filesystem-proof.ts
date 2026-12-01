import { createHash, randomUUID } from "node:crypto";
import { constants as filesystemConstants } from "node:fs";
import { access, copyFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  PUBLISH_BUNDLE_DIGEST_ALGORITHM,
  PUBLISH_BUNDLE_ERROR_CODES,
  PUBLISH_BUNDLE_MANIFEST_VERSION,
  type PublishBundleErrorCode,
} from "./constants.ts";
// Gallery frozen copies are the only filesystem bundles, so every validation
// here (activate, staged copy, stored bundle on rollback/replay) uses its rule.
import {
  galleryBundleContentTypeForPath,
  type PublishBundleManifestInput,
  type PublishBundleValidationError,
  type ValidatedPublishBundleManifest,
  validatePublishBundleManifest,
} from "./manifest.ts";

export const FILESYSTEM_PROOF_STATE_VERSION = 1 as const;
export const FILESYSTEM_PROOF_BUNDLE_VERSION = 1 as const;
export const FILESYSTEM_PROOF_STATE_FILE = "state.json" as const;
export const FILESYSTEM_PROOF_BUNDLES_DIRECTORY = "bundles" as const;
export const FILESYSTEM_PROOF_CONTENT_DIRECTORY = "content" as const;
export const FILESYSTEM_PROOF_MANIFEST_FILE = "manifest.json" as const;

const FILESYSTEM_PROOF_INPUT_INVALID = "FILESYSTEM_PROOF_INPUT_INVALID";
const FILESYSTEM_PROOF_STATE_INVALID = "FILESYSTEM_PROOF_STATE_INVALID";

export const FILESYSTEM_PROOF_ACTIONS = ["activate", "rollback"] as const;
export const FILESYSTEM_PROOF_RESULTS = ["succeeded", "failed", "conflict"] as const;
export const FILESYSTEM_PROOF_ERROR_CODES = [
  "BUNDLE_VALIDATION_FAILED",
  "BUNDLE_COPY_FAILED",
  "IMMUTABLE_BUNDLE_INVALID",
  "INJECTED_PARTIAL_COPY_FAILURE",
  "INJECTED_PRE_STATE_COMMIT_FAILURE",
  "EXPECTED_ACTIVE_BUNDLE_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "STATE_COMMIT_FAILED",
] as const;

export type FilesystemProofAction = (typeof FILESYSTEM_PROOF_ACTIONS)[number];
export type FilesystemProofResult = (typeof FILESYSTEM_PROOF_RESULTS)[number];
export type FilesystemProofErrorCode = (typeof FILESYSTEM_PROOF_ERROR_CODES)[number];

export interface FilesystemProofActor {
  kind: "runner";
  principal: string;
}

interface FilesystemProofOperationFields {
  action: FilesystemProofAction;
  result: FilesystemProofResult;
  contract_version: typeof PUBLISH_BUNDLE_MANIFEST_VERSION;
  bundle_version: typeof FILESYSTEM_PROOF_BUNDLE_VERSION;
  bundle_id: string | null;
  bundle_digest: string | null;
  previous_bundle_id: string | null;
  active_bundle_id: string | null;
  source_sha: string;
  runner_time: string;
  idempotency_key: string;
}

export type FilesystemProofOperationResult =
  | (FilesystemProofOperationFields & {
      ok: true;
      result: "succeeded";
      bundle_id: string;
      bundle_digest: string;
      active_bundle_id: string;
    })
  | (FilesystemProofOperationFields & {
      ok: false;
      result: "failed" | "conflict";
      error_code: FilesystemProofErrorCode;
      validation_errors: PublishBundleValidationError[];
    });

export interface FilesystemProofAuditEvent {
  sequence: number;
  action: FilesystemProofAction;
  actor: FilesystemProofActor;
  contract_version: typeof PUBLISH_BUNDLE_MANIFEST_VERSION;
  bundle_version: typeof FILESYSTEM_PROOF_BUNDLE_VERSION;
  previous_bundle_id: string | null;
  next_bundle_id: string | null;
  bundle_id: string | null;
  source_sha: string;
  runner_time: string;
  idempotency_key: string;
  bundle_digest: string | null;
  result: FilesystemProofResult;
  error_code: FilesystemProofErrorCode | null;
}

export interface FilesystemProofState {
  state_version: typeof FILESYSTEM_PROOF_STATE_VERSION;
  active_bundle_id: string | null;
  idempotency_results: Record<string, FilesystemProofOperationResult>;
  audit_events: FilesystemProofAuditEvent[];
}

interface FilesystemProofOperationMetadata {
  proofRoot: string;
  expectedActiveBundleId: string | null;
  actor: FilesystemProofActor;
  sourceSha: string;
  runnerTime: string;
  idempotencyKey: string;
}

export interface ActivateFilesystemBundleInput extends FilesystemProofOperationMetadata {
  sourceRoot: string;
  manifest: unknown;
}

export interface RollbackFilesystemBundleInput extends FilesystemProofOperationMetadata {
  targetBundleId: string;
}

export interface FilesystemProofFaultInjection {
  failAfterCopiedFiles?: number;
  failBeforeStateCommit?: boolean;
  failStateWrite?: boolean;
  failStateRename?: boolean;
  beforeStateCommit?: () => Promise<void>;
}

const BUNDLE_ID_PATTERN = /^[a-f0-9]{64}$/;
const SOURCE_SHA_PATTERN = /^[a-f0-9]{7,64}$/;
const operationMutexes = new Map<string, Promise<void>>();

class FilesystemProofFailure extends Error {
  constructor(readonly code: FilesystemProofErrorCode) {
    super(code);
    this.name = "FilesystemProofFailure";
  }
}

export async function activateFilesystemBundle(
  input: ActivateFilesystemBundleInput,
  fault: FilesystemProofFaultInjection = {},
): Promise<FilesystemProofOperationResult> {
  assertMetadata(input);
  if (typeof input.sourceRoot !== "string" || input.sourceRoot.length === 0) {
    throw new Error(FILESYSTEM_PROOF_INPUT_INVALID);
  }
  return withOperationMutex(input.proofRoot, async (proofRoot) => {
    const state = await readFilesystemProofState(proofRoot);
    const replay = await resolveActivationIdempotency(proofRoot, state, input, fault);
    if (replay) return replay;

    const validation = await validatePublishBundleManifest({
      bundleRoot: input.sourceRoot,
      manifest: input.manifest,
      contentTypeForPath: galleryBundleContentTypeForPath,
    });
    if (!validation.ok) {
      const failure = failedResult({
        action: "activate",
        result: "failed",
        bundleId: null,
        bundleDigest: null,
        state,
        input,
        errorCode: "BUNDLE_VALIDATION_FAILED",
        validationErrors: validation.errors,
      });
      return commitOperationResult(proofRoot, state, failure, input.actor, false, fault);
    }

    const bundleId = validation.bundleDigest;
    const idempotency = await resolveIdempotency({
      proofRoot,
      state,
      action: "activate",
      bundleId,
      bundleDigest: validation.bundleDigest,
      input,
      fault,
    });
    if (idempotency) return idempotency;

    if (input.expectedActiveBundleId !== state.active_bundle_id) {
      const conflict = failedResult({
        action: "activate",
        result: "conflict",
        bundleId,
        bundleDigest: validation.bundleDigest,
        state,
        input,
        errorCode: "EXPECTED_ACTIVE_BUNDLE_CONFLICT",
      });
      return commitOperationResult(proofRoot, state, conflict, input.actor, true, fault);
    }

    try {
      await prepareImmutableBundle({
        proofRoot,
        sourceRoot: input.sourceRoot,
        manifest: validation.manifest,
        bundleDigest: validation.bundleDigest,
        fault,
      });
      await runBeforeStateCommitFault(fault);
    } catch (error) {
      const failure = failedResult({
        action: "activate",
        result: "failed",
        bundleId,
        bundleDigest: validation.bundleDigest,
        state,
        input,
        errorCode: failureCode(error, "BUNDLE_COPY_FAILED"),
      });
      return commitOperationResult(proofRoot, state, failure, input.actor, true, fault);
    }

    const success = succeededResult({
      action: "activate",
      bundleId,
      bundleDigest: validation.bundleDigest,
      state,
      input,
    });
    return commitOperationResult(proofRoot, state, success, input.actor, true, fault);
  });
}

export async function rollbackFilesystemBundle(
  input: RollbackFilesystemBundleInput,
  fault: FilesystemProofFaultInjection = {},
): Promise<FilesystemProofOperationResult> {
  assertMetadata(input);
  return withOperationMutex(input.proofRoot, async (proofRoot) => {
    const state = await readFilesystemProofState(proofRoot);
    const bundleDigest = BUNDLE_ID_PATTERN.test(input.targetBundleId) ? input.targetBundleId : null;
    const idempotency = await resolveIdempotency({
      proofRoot,
      state,
      action: "rollback",
      bundleId: bundleDigest,
      bundleDigest,
      input,
      fault,
    });
    if (idempotency) return idempotency;

    if (input.expectedActiveBundleId !== state.active_bundle_id) {
      const conflict = failedResult({
        action: "rollback",
        result: "conflict",
        bundleId: bundleDigest,
        bundleDigest,
        state,
        input,
        errorCode: "EXPECTED_ACTIVE_BUNDLE_CONFLICT",
      });
      return commitOperationResult(proofRoot, state, conflict, input.actor, true, fault);
    }

    if (!bundleDigest || !(await validateStoredBundle(proofRoot, input.targetBundleId))) {
      const failure = failedResult({
        action: "rollback",
        result: "failed",
        bundleId: bundleDigest,
        bundleDigest,
        state,
        input,
        errorCode: "IMMUTABLE_BUNDLE_INVALID",
      });
      return commitOperationResult(proofRoot, state, failure, input.actor, true, fault);
    }

    try {
      await runBeforeStateCommitFault(fault);
    } catch (error) {
      const failure = failedResult({
        action: "rollback",
        result: "failed",
        bundleId: input.targetBundleId,
        bundleDigest,
        state,
        input,
        errorCode: failureCode(error, "INJECTED_PRE_STATE_COMMIT_FAILURE"),
      });
      return commitOperationResult(proofRoot, state, failure, input.actor, true, fault);
    }

    const success = succeededResult({
      action: "rollback",
      bundleId: input.targetBundleId,
      bundleDigest,
      state,
      input,
    });
    return commitOperationResult(proofRoot, state, success, input.actor, true, fault);
  });
}

async function resolveActivationIdempotency(
  proofRoot: string,
  state: FilesystemProofState,
  input: ActivateFilesystemBundleInput,
  fault: FilesystemProofFaultInjection,
): Promise<FilesystemProofOperationResult | null> {
  const existing = ownIdempotencyResult(state, input.idempotencyKey);
  if (!existing) return null;
  const bundleDigest = digestManifestForIdempotency(input.manifest);
  if (!bundleDigest) return null;
  if (existing.action === "activate" && existing.bundle_digest === bundleDigest) {
    if (existing.ok && !(await validateStoredBundle(proofRoot, existing.bundle_id))) {
      const failure = failedResult({
        action: "activate",
        result: "failed",
        bundleId: existing.bundle_id,
        bundleDigest,
        state,
        input,
        errorCode: "IMMUTABLE_BUNDLE_INVALID",
      });
      return commitOperationResult(proofRoot, state, failure, input.actor, false, fault);
    }
    return existing;
  }

  const conflict = failedResult({
    action: "activate",
    result: "conflict",
    bundleId: bundleDigest,
    bundleDigest,
    state,
    input,
    errorCode: "IDEMPOTENCY_CONFLICT",
  });
  return commitOperationResult(proofRoot, state, conflict, input.actor, false, fault);
}

export async function readFilesystemProofState(proofRoot: string): Promise<FilesystemProofState> {
  const statePath = join(proofRoot, FILESYSTEM_PROOF_STATE_FILE);
  let serialized: string;
  try {
    const stateStats = await lstat(statePath);
    if (stateStats.isSymbolicLink() || !stateStats.isFile()) {
      throw new Error(FILESYSTEM_PROOF_STATE_INVALID);
    }
    serialized = await readFile(statePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return emptyState();
    if (error instanceof Error && error.message === FILESYSTEM_PROOF_STATE_INVALID) throw error;
    throw new Error("FILESYSTEM_PROOF_STATE_READ_FAILED");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error(FILESYSTEM_PROOF_STATE_INVALID);
  }
  if (!isFilesystemProofState(parsed)) {
    throw new Error(FILESYSTEM_PROOF_STATE_INVALID);
  }
  return parsed;
}

async function resolveIdempotency(options: {
  proofRoot: string;
  state: FilesystemProofState;
  action: FilesystemProofAction;
  bundleId: string | null;
  bundleDigest: string | null;
  input: FilesystemProofOperationMetadata;
  fault: FilesystemProofFaultInjection;
}): Promise<FilesystemProofOperationResult | null> {
  const existing = ownIdempotencyResult(options.state, options.input.idempotencyKey);
  if (!existing) return null;
  if (existing.action === options.action && existing.bundle_digest === options.bundleDigest) {
    return existing;
  }

  const conflict = failedResult({
    action: options.action,
    result: "conflict",
    bundleId: options.bundleId,
    bundleDigest: options.bundleDigest,
    state: options.state,
    input: options.input,
    errorCode: "IDEMPOTENCY_CONFLICT",
  });
  return commitOperationResult(options.proofRoot, options.state, conflict, options.input.actor, false, options.fault);
}

function ownIdempotencyResult(
  state: FilesystemProofState,
  idempotencyKey: string,
): FilesystemProofOperationResult | undefined {
  return Object.hasOwn(state.idempotency_results, idempotencyKey)
    ? state.idempotency_results[idempotencyKey]
    : undefined;
}

async function prepareImmutableBundle(options: {
  proofRoot: string;
  sourceRoot: string;
  manifest: ValidatedPublishBundleManifest;
  bundleDigest: string;
  fault: FilesystemProofFaultInjection;
}): Promise<void> {
  const bundlesRoot = join(options.proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
  const finalBundleRoot = join(bundlesRoot, options.bundleDigest);
  await ensureOwnedBundlesDirectory(bundlesRoot);

  if (await pathExists(finalBundleRoot)) {
    if (!(await validateStoredBundle(options.proofRoot, options.bundleDigest))) {
      throw new FilesystemProofFailure("IMMUTABLE_BUNDLE_INVALID");
    }
    return;
  }

  const stagingRoot = join(options.proofRoot, `.staging-${options.bundleDigest}-${randomUUID()}`);
  const stagingContentRoot = join(stagingRoot, FILESYSTEM_PROOF_CONTENT_DIRECTORY);
  let promoted = false;
  try {
    await mkdir(stagingContentRoot, { recursive: true });
    let copiedFiles = 0;
    for (const file of options.manifest.files) {
      const destination = join(stagingContentRoot, file.path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(options.sourceRoot, file.path), destination, filesystemConstants.COPYFILE_EXCL);
      copiedFiles += 1;
      if (options.fault.failAfterCopiedFiles !== undefined && copiedFiles >= options.fault.failAfterCopiedFiles) {
        throw new FilesystemProofFailure("INJECTED_PARTIAL_COPY_FAILURE");
      }
    }

    const storedManifest = toManifestInput(options.manifest);
    const stagedValidation = await validatePublishBundleManifest({
      bundleRoot: stagingContentRoot,
      manifest: storedManifest,
      contentTypeForPath: galleryBundleContentTypeForPath,
    });
    if (!stagedValidation.ok || stagedValidation.bundleDigest !== options.bundleDigest) {
      throw new FilesystemProofFailure("IMMUTABLE_BUNDLE_INVALID");
    }
    await writeFile(join(stagingRoot, FILESYSTEM_PROOF_MANIFEST_FILE), `${JSON.stringify(storedManifest, null, 2)}\n`, {
      flag: "wx",
    });
    await rename(stagingRoot, finalBundleRoot);
    promoted = true;
  } finally {
    if (!promoted) {
      await rm(stagingRoot, { recursive: true, force: true });
    }
  }
}

async function validateStoredBundle(proofRoot: string, bundleId: string): Promise<boolean> {
  if (!BUNDLE_ID_PATTERN.test(bundleId)) return false;
  const bundlesRoot = join(proofRoot, FILESYSTEM_PROOF_BUNDLES_DIRECTORY);
  if (!(await isOwnedBundlesDirectory(bundlesRoot))) return false;
  const bundleRoot = join(bundlesRoot, bundleId);
  const contentRoot = join(bundleRoot, FILESYSTEM_PROOF_CONTENT_DIRECTORY);
  let manifest: unknown;
  try {
    const bundleStats = await lstat(bundleRoot);
    const contentStats = await lstat(contentRoot);
    const manifestStats = await lstat(join(bundleRoot, FILESYSTEM_PROOF_MANIFEST_FILE));
    if (
      bundleStats.isSymbolicLink() ||
      !bundleStats.isDirectory() ||
      contentStats.isSymbolicLink() ||
      !contentStats.isDirectory() ||
      manifestStats.isSymbolicLink() ||
      !manifestStats.isFile()
    ) {
      return false;
    }
    manifest = JSON.parse(await readFile(join(bundleRoot, FILESYSTEM_PROOF_MANIFEST_FILE), "utf8"));
  } catch {
    return false;
  }
  const validation = await validatePublishBundleManifest({
    bundleRoot: contentRoot,
    manifest,
    contentTypeForPath: galleryBundleContentTypeForPath,
  });
  return validation.ok && validation.bundleDigest === bundleId;
}

async function runBeforeStateCommitFault(fault: FilesystemProofFaultInjection): Promise<void> {
  await fault.beforeStateCommit?.();
  if (fault.failBeforeStateCommit) {
    throw new FilesystemProofFailure("INJECTED_PRE_STATE_COMMIT_FAILURE");
  }
}

function succeededResult(options: {
  action: FilesystemProofAction;
  bundleId: string;
  bundleDigest: string;
  state: FilesystemProofState;
  input: FilesystemProofOperationMetadata;
}): FilesystemProofOperationResult {
  return {
    ok: true,
    action: options.action,
    result: "succeeded",
    contract_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
    bundle_version: FILESYSTEM_PROOF_BUNDLE_VERSION,
    bundle_id: options.bundleId,
    bundle_digest: options.bundleDigest,
    previous_bundle_id: options.state.active_bundle_id,
    active_bundle_id: options.bundleId,
    source_sha: options.input.sourceSha,
    runner_time: options.input.runnerTime,
    idempotency_key: options.input.idempotencyKey,
  };
}

function failedResult(options: {
  action: FilesystemProofAction;
  result: "failed" | "conflict";
  bundleId: string | null;
  bundleDigest: string | null;
  state: FilesystemProofState;
  input: FilesystemProofOperationMetadata;
  errorCode: FilesystemProofErrorCode;
  validationErrors?: PublishBundleValidationError[];
}): FilesystemProofOperationResult {
  return {
    ok: false,
    action: options.action,
    result: options.result,
    contract_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
    bundle_version: FILESYSTEM_PROOF_BUNDLE_VERSION,
    bundle_id: options.bundleId,
    bundle_digest: options.bundleDigest,
    previous_bundle_id: options.state.active_bundle_id,
    active_bundle_id: options.state.active_bundle_id,
    source_sha: options.input.sourceSha,
    runner_time: options.input.runnerTime,
    idempotency_key: options.input.idempotencyKey,
    error_code: options.errorCode,
    validation_errors: options.validationErrors ?? [],
  };
}

async function commitOperationResult(
  proofRoot: string,
  state: FilesystemProofState,
  result: FilesystemProofOperationResult,
  actor: FilesystemProofActor,
  storeIdempotency: boolean,
  fault: FilesystemProofFaultInjection,
): Promise<FilesystemProofOperationResult> {
  const nextState: FilesystemProofState = {
    state_version: FILESYSTEM_PROOF_STATE_VERSION,
    active_bundle_id: result.active_bundle_id,
    idempotency_results: {
      ...state.idempotency_results,
      ...(storeIdempotency ? { [result.idempotency_key]: result } : {}),
    },
    audit_events: [
      ...state.audit_events,
      {
        sequence: state.audit_events.length + 1,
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
      },
    ],
  };
  try {
    await writeStateAtomically(proofRoot, nextState, fault);
    return result;
  } catch {
    return {
      ok: false,
      action: result.action,
      result: "failed",
      contract_version: result.contract_version,
      bundle_version: result.bundle_version,
      bundle_id: result.bundle_id,
      bundle_digest: result.bundle_digest,
      previous_bundle_id: state.active_bundle_id,
      active_bundle_id: state.active_bundle_id,
      source_sha: result.source_sha,
      runner_time: result.runner_time,
      idempotency_key: result.idempotency_key,
      error_code: "STATE_COMMIT_FAILED",
      validation_errors: [],
    };
  }
}

async function writeStateAtomically(
  proofRoot: string,
  state: FilesystemProofState,
  fault: FilesystemProofFaultInjection,
): Promise<void> {
  const statePath = join(proofRoot, FILESYSTEM_PROOF_STATE_FILE);
  const temporaryPath = join(proofRoot, `.${FILESYSTEM_PROOF_STATE_FILE}-${randomUUID()}.tmp`);
  let committed = false;
  try {
    if (fault.failStateWrite) {
      throw new FilesystemProofFailure("STATE_COMMIT_FAILED");
    }
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" });
    if (fault.failStateRename) {
      throw new FilesystemProofFailure("STATE_COMMIT_FAILED");
    }
    await rename(temporaryPath, statePath);
    committed = true;
  } catch {
    throw new FilesystemProofFailure("STATE_COMMIT_FAILED");
  } finally {
    if (!committed) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

async function withOperationMutex<T>(
  proofRoot: string,
  operation: (canonicalProofRoot: string) => Promise<T>,
): Promise<T> {
  const key = await canonicalizeProofRoot(proofRoot);
  const previous = operationMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const current = previous.catch(() => undefined).then(() => gate);
  operationMutexes.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await operation(key);
  } finally {
    release();
    if (operationMutexes.get(key) === current) {
      operationMutexes.delete(key);
    }
  }
}

async function canonicalizeProofRoot(proofRoot: string): Promise<string> {
  try {
    await mkdir(resolve(proofRoot), { recursive: true });
    return await realpath(proofRoot);
  } catch {
    throw new Error("FILESYSTEM_PROOF_ROOT_INVALID");
  }
}

async function ensureOwnedBundlesDirectory(bundlesRoot: string): Promise<void> {
  try {
    await mkdir(bundlesRoot);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") throw error;
  }
  if (!(await isOwnedBundlesDirectory(bundlesRoot))) {
    throw new FilesystemProofFailure("IMMUTABLE_BUNDLE_INVALID");
  }
}

async function isOwnedBundlesDirectory(bundlesRoot: string): Promise<boolean> {
  try {
    const stats = await lstat(bundlesRoot);
    return !stats.isSymbolicLink() && stats.isDirectory();
  } catch {
    return false;
  }
}

function digestManifestForIdempotency(raw: unknown): string | null {
  if (
    !isPlainObject(raw) ||
    !hasExactFields(raw, ["schema_version", "files"]) ||
    raw.schema_version !== PUBLISH_BUNDLE_MANIFEST_VERSION ||
    !Array.isArray(raw.files)
  ) {
    return null;
  }

  const files: PublishBundleManifestInput["files"] = [];
  for (const file of raw.files) {
    if (
      !isPlainObject(file) ||
      !hasExactFields(file, ["path", "content_type", "size_bytes", "sha256"]) ||
      typeof file.path !== "string" ||
      typeof file.content_type !== "string" ||
      typeof file.size_bytes !== "number" ||
      !Number.isSafeInteger(file.size_bytes) ||
      typeof file.sha256 !== "string"
    ) {
      return null;
    }
    files.push({
      path: file.path,
      content_type: file.content_type,
      size_bytes: file.size_bytes,
      sha256: file.sha256,
    });
  }
  files.sort((left, right) => compareStrings(left.path, right.path));
  return createHash(PUBLISH_BUNDLE_DIGEST_ALGORITHM)
    .update(JSON.stringify({ schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files }))
    .digest("hex");
}

function hasExactFields(raw: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(raw);
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(raw, field));
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function toManifestInput(manifest: ValidatedPublishBundleManifest): PublishBundleManifestInput {
  return {
    schema_version: manifest.schemaVersion,
    files: manifest.files.map((file) => ({
      path: file.path,
      content_type: file.contentType,
      size_bytes: file.sizeBytes,
      sha256: file.sha256,
    })),
  };
}

function emptyState(): FilesystemProofState {
  return {
    state_version: FILESYSTEM_PROOF_STATE_VERSION,
    active_bundle_id: null,
    idempotency_results: {},
    audit_events: [],
  };
}

function assertMetadata(input: unknown): asserts input is FilesystemProofOperationMetadata {
  if (
    !isPlainObject(input) ||
    typeof input.proofRoot !== "string" ||
    input.proofRoot.length === 0 ||
    !isIdempotencyKey(input.idempotencyKey) ||
    !isPlainObject(input.actor) ||
    !hasExactFields(input.actor, ["kind", "principal"]) ||
    !isActor(input.actor) ||
    typeof input.sourceSha !== "string" ||
    !SOURCE_SHA_PATTERN.test(input.sourceSha) ||
    !isRunnerTime(input.runnerTime) ||
    (input.expectedActiveBundleId !== null &&
      (typeof input.expectedActiveBundleId !== "string" || !BUNDLE_ID_PATTERN.test(input.expectedActiveBundleId)))
  ) {
    throw new Error(FILESYSTEM_PROOF_INPUT_INVALID);
  }
}

function failureCode(error: unknown, fallback: FilesystemProofErrorCode): FilesystemProofErrorCode {
  return error instanceof FilesystemProofFailure ? error.code : fallback;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isFilesystemProofState(raw: unknown): raw is FilesystemProofState {
  if (!isPlainObject(raw)) return false;
  if (raw.state_version !== FILESYSTEM_PROOF_STATE_VERSION) return false;
  if (!isNullableBundleId(raw.active_bundle_id)) return false;
  if (!isPlainObject(raw.idempotency_results) || !Array.isArray(raw.audit_events)) return false;

  const idempotencyResults: Array<[string, FilesystemProofOperationResult]> = [];
  for (const [key, result] of Object.entries(raw.idempotency_results)) {
    if (!isOperationResult(result) || result.idempotency_key !== key) return false;
    idempotencyResults.push([key, result]);
  }

  let previousActiveBundleId: string | null = null;
  const auditEvents: FilesystemProofAuditEvent[] = [];
  for (const [index, event] of raw.audit_events.entries()) {
    if (!isAuditEvent(event) || event.sequence !== index + 1 || event.previous_bundle_id !== previousActiveBundleId) {
      return false;
    }
    previousActiveBundleId = event.next_bundle_id;
    auditEvents.push(event);
  }
  if (raw.active_bundle_id !== previousActiveBundleId) return false;

  return idempotencyResults.every(([, result]) =>
    auditEvents.some((event) => auditEventRepresentsResult(event, result)),
  );
}

function isOperationResult(raw: unknown): raw is FilesystemProofOperationResult {
  if (!isPlainObject(raw) || typeof raw.ok !== "boolean") return false;
  if (!isOperationFields(raw)) return false;
  if (raw.ok) {
    return (
      raw.result === "succeeded" &&
      typeof raw.bundle_id === "string" &&
      typeof raw.bundle_digest === "string" &&
      typeof raw.active_bundle_id === "string" &&
      raw.bundle_id === raw.bundle_digest &&
      raw.active_bundle_id === raw.bundle_id
    );
  }
  return (
    (raw.result === "failed" || raw.result === "conflict") &&
    isProofErrorCode(raw.error_code) &&
    Array.isArray(raw.validation_errors) &&
    raw.validation_errors.every(isValidationError) &&
    raw.active_bundle_id === raw.previous_bundle_id &&
    nullableBundlePairMatches(raw.bundle_id, raw.bundle_digest)
  );
}

function isOperationFields(raw: Record<string, unknown>): boolean {
  return (
    isProofAction(raw.action) &&
    isProofResult(raw.result) &&
    raw.contract_version === PUBLISH_BUNDLE_MANIFEST_VERSION &&
    raw.bundle_version === FILESYSTEM_PROOF_BUNDLE_VERSION &&
    isNullableBundleId(raw.bundle_id) &&
    isNullableBundleId(raw.bundle_digest) &&
    isNullableBundleId(raw.previous_bundle_id) &&
    isNullableBundleId(raw.active_bundle_id) &&
    typeof raw.source_sha === "string" &&
    SOURCE_SHA_PATTERN.test(raw.source_sha) &&
    isRunnerTime(raw.runner_time) &&
    isIdempotencyKey(raw.idempotency_key)
  );
}

function isAuditEvent(raw: unknown): raw is FilesystemProofAuditEvent {
  if (!isPlainObject(raw) || !Number.isSafeInteger(raw.sequence) || (raw.sequence as number) <= 0) return false;
  if (
    !isOperationFields({
      ...raw,
      ok: raw.result === "succeeded",
      previous_bundle_id: raw.previous_bundle_id,
      active_bundle_id: raw.next_bundle_id,
    }) ||
    !isActor(raw.actor)
  ) {
    return false;
  }
  if (raw.result === "succeeded") {
    return (
      raw.error_code === null &&
      typeof raw.bundle_id === "string" &&
      raw.bundle_id === raw.bundle_digest &&
      raw.next_bundle_id === raw.bundle_id
    );
  }
  return (
    isProofErrorCode(raw.error_code) &&
    raw.next_bundle_id === raw.previous_bundle_id &&
    nullableBundlePairMatches(raw.bundle_id, raw.bundle_digest)
  );
}

function auditEventRepresentsResult(event: FilesystemProofAuditEvent, result: FilesystemProofOperationResult): boolean {
  return (
    event.action === result.action &&
    event.contract_version === result.contract_version &&
    event.bundle_version === result.bundle_version &&
    event.previous_bundle_id === result.previous_bundle_id &&
    event.next_bundle_id === result.active_bundle_id &&
    event.bundle_id === result.bundle_id &&
    event.source_sha === result.source_sha &&
    event.runner_time === result.runner_time &&
    event.idempotency_key === result.idempotency_key &&
    event.bundle_digest === result.bundle_digest &&
    event.result === result.result &&
    event.error_code === (result.ok ? null : result.error_code)
  );
}

function nullableBundlePairMatches(left: unknown, right: unknown): boolean {
  return (left === null && right === null) || (typeof left === "string" && left === right);
}

function isActor(raw: unknown): raw is FilesystemProofActor {
  return isPlainObject(raw) && raw.kind === "runner" && typeof raw.principal === "string" && raw.principal.length > 0;
}

function isValidationError(raw: unknown): raw is PublishBundleValidationError {
  return (
    isPlainObject(raw) &&
    isPublishBundleErrorCode(raw.code) &&
    typeof raw.field === "string" &&
    typeof raw.reason === "string" &&
    typeof raw.hint === "string"
  );
}

function isPublishBundleErrorCode(raw: unknown): raw is PublishBundleErrorCode {
  return typeof raw === "string" && PUBLISH_BUNDLE_ERROR_CODES.includes(raw as PublishBundleErrorCode);
}

function isNullableBundleId(raw: unknown): raw is string | null {
  return raw === null || (typeof raw === "string" && BUNDLE_ID_PATTERN.test(raw));
}

function isProofAction(raw: unknown): raw is FilesystemProofAction {
  return typeof raw === "string" && FILESYSTEM_PROOF_ACTIONS.includes(raw as FilesystemProofAction);
}

function isProofResult(raw: unknown): raw is FilesystemProofResult {
  return typeof raw === "string" && FILESYSTEM_PROOF_RESULTS.includes(raw as FilesystemProofResult);
}

function isProofErrorCode(raw: unknown): raw is FilesystemProofErrorCode {
  return typeof raw === "string" && FILESYSTEM_PROOF_ERROR_CODES.includes(raw as FilesystemProofErrorCode);
}

function isRunnerTime(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0;
}

function isIdempotencyKey(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0;
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const prototype = Object.getPrototypeOf(raw);
  return prototype === Object.prototype || prototype === null;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
