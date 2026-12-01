import { closeSync, fchmodSync, fstatSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isValidUUID } from "@/shared/validation.ts";
import {
  CHAT_CONTEXT_RECEIPT_HKDF_INFO,
  signChatContextPayload,
  verifyChatContextPayloadAuthentication,
} from "./chat-context-auth.ts";
import { type ChatContextCleanupLimits, clearChatContextDirectoryContentsBounded } from "./chat-context-cleanup.ts";
import {
  assertChatContextSlug,
  CHAT_CONTEXT_LOGICAL_DIRECTORY,
  CHAT_CONTEXT_STORE_DIRECTORY,
  resolveExternalChatContextPaths,
} from "./chat-context-paths.ts";
import {
  assertDirectoryChildBinding,
  DIRECTORY_OPEN_FLAGS,
  ensureDirectoryPathAt,
  forEachDirectoryNameAt,
  openDirectoryChildFd,
  openEnumeratedDirectoryChildFd,
  readFileAtBoundedResult,
  removeEmptyDirectoryEntryIfPresent,
  renameDirectoryEntryExclusive,
  unlinkFileAt,
  writeFileExclusiveAt,
  writeFileInDirectoryAt,
} from "./directory-fd.ts";

const CHAT_CONTEXT_RECEIPT_MAX_BYTES = 2_048;
const CHAT_CONTEXT_ORPHAN_SCAN_MAX_ENTRIES = 50_000;

interface ChatContextReceiptPayload {
  version: 2;
  phase: "prepared" | "published";
  taskId: string;
  projectId: string;
  slug: string;
  stagingName: string;
  rootDev: string;
  rootIno: string;
}

interface ChatContextReceipt extends ChatContextReceiptPayload {
  hmacSha256: string;
}

type ChatContextPublicationState = "absent" | "prepared" | "published";

interface OpenedExternalContextParent {
  artifactsHandle: Awaited<ReturnType<typeof open>>;
  storeFd: number;
  storeIdentity: { dev: number | bigint; ino: number | bigint };
  parentFd: number;
  parentIdentity: { dev: number | bigint; ino: number | bigint };
}

export interface OpenedLegacyContextParent {
  cwdHandle: Awaited<ReturnType<typeof open>>;
  parentFd: number;
  parentIdentity: { dev: number | bigint; ino: number | bigint };
}

export async function openSafeExternalContextParent(
  cwdPath: string,
  projectId: string,
  beforeChmod?: () => Promise<void>,
): Promise<OpenedExternalContextParent> {
  const paths = resolveExternalChatContextPaths(cwdPath, projectId, "chat");
  const artifactsHandle = await open(paths.artifactsRoot, DIRECTORY_OPEN_FLAGS);
  let storeFd: number | null = null;
  let parentFd: number | null = null;
  try {
    validateCanonicalProjectBinding(artifactsHandle.fd, cwdPath, projectId);
    ensureDirectoryPathAt(artifactsHandle.fd, basename(paths.storeRoot));
    storeFd = openDirectoryChildFd(artifactsHandle.fd, basename(paths.storeRoot));
    const storeIdentity = fstatSync(storeFd);
    fchmodSync(storeFd, 0o700);
    ensureDirectoryPathAt(storeFd, projectId);
    parentFd = openDirectoryChildFd(storeFd, projectId);
    const parentIdentity = fstatSync(parentFd);
    await beforeChmod?.();
    fchmodSync(parentFd, 0o700);
    assertExternalContextParentIdentity(artifactsHandle.fd, storeFd, storeIdentity, projectId, parentIdentity);
    return { artifactsHandle, storeFd, storeIdentity, parentFd, parentIdentity };
  } catch (error) {
    if (parentFd !== null) closeSync(parentFd);
    if (storeFd !== null) closeSync(storeFd);
    await artifactsHandle.close();
    throw error;
  }
}

export async function openExistingExternalContextParent(
  cwdPath: string,
  projectId: string,
  beforeBindingCheck?: () => Promise<void>,
): Promise<OpenedExternalContextParent | null> {
  const paths = resolveExternalChatContextPaths(cwdPath, projectId, "chat");
  let artifactsHandle: Awaited<ReturnType<typeof open>>;
  try {
    artifactsHandle = await open(paths.artifactsRoot, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }

  let storeFd: number | null = null;
  let parentFd: number | null = null;
  try {
    try {
      validateCanonicalProjectBinding(artifactsHandle.fd, cwdPath, projectId);
    } catch (error) {
      if (isMissingPathError(error)) {
        await artifactsHandle.close();
        return null;
      }
      throw error;
    }
    try {
      storeFd = openDirectoryChildFd(artifactsHandle.fd, basename(paths.storeRoot));
      parentFd = openDirectoryChildFd(storeFd, projectId);
    } catch (error) {
      if (isMissingPathError(error)) {
        if (storeFd !== null) closeSync(storeFd);
        await artifactsHandle.close();
        return null;
      }
      throw error;
    }
    const storeIdentity = fstatSync(storeFd);
    const parentIdentity = fstatSync(parentFd);
    await beforeBindingCheck?.();
    assertExternalContextParentIdentity(artifactsHandle.fd, storeFd, storeIdentity, projectId, parentIdentity);
    return { artifactsHandle, storeFd, storeIdentity, parentFd, parentIdentity };
  } catch (error) {
    if (parentFd !== null) closeSync(parentFd);
    if (storeFd !== null) closeSync(storeFd);
    await artifactsHandle.close();
    throw error;
  }
}

export function assertExternalContextParentIdentity(
  artifactsFd: number,
  storeFd: number,
  storeIdentity: { dev: number | bigint; ino: number | bigint },
  projectId: string,
  projectIdentity: { dev: number | bigint; ino: number | bigint },
): void {
  assertDirectoryChildBinding(artifactsFd, CHAT_CONTEXT_STORE_DIRECTORY, storeIdentity);
  assertDirectoryChildBinding(storeFd, projectId, projectIdentity);
}

/**
 * Opens a directory entry in the project tree's legacy `.context` area, or null
 * when it is missing or is not a directory (a file or symlink there is the
 * user's project data, never a chat context Studio owns).
 */
export function openLegacyContextEntry(parentFd: number, name: string): number | null {
  try {
    return openEnumeratedDirectoryChildFd(parentFd, name);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function openExistingLegacyContextParent(cwdPath: string): Promise<OpenedLegacyContextParent | null> {
  let cwdHandle: Awaited<ReturnType<typeof open>>;
  try {
    cwdHandle = await open(resolve(cwdPath), DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  let parentFd: number | null = null;
  try {
    parentFd = openLegacyContextEntry(cwdHandle.fd, CHAT_CONTEXT_LOGICAL_DIRECTORY);
    if (parentFd === null) {
      await cwdHandle.close();
      return null;
    }
    const parentIdentity = fstatSync(parentFd);
    assertDirectoryChildBinding(cwdHandle.fd, CHAT_CONTEXT_LOGICAL_DIRECTORY, parentIdentity);
    return { cwdHandle, parentFd, parentIdentity };
  } catch (error) {
    if (parentFd !== null) closeSync(parentFd);
    await cwdHandle.close();
    throw error;
  }
}

export function validateExternalProjectStore(
  contextParentFd: number,
  knownContexts: ReadonlyMap<string, Date | null>,
): void {
  forEachDirectoryNameAt(contextParentFd, (name) => {
    const receiptSlug = chatContextSlugFromReceiptName(name);
    if (receiptSlug !== null) {
      if (!knownContexts.has(receiptSlug)) {
        throw new Error(`external chat context store contains an unknown receipt: ${name}`);
      }
      return;
    }
    const initializedAt = knownContexts.get(name);
    if (!initializedAt) {
      throw new Error(`external chat context store contains an unknown entry: ${name}`);
    }
    const contextFd = openExistingDirectoryChild(contextParentFd, name);
    if (contextFd === null) {
      throw new Error(`external chat context store entry is unsafe: ${name}`);
    }
    try {
      if ((fstatSync(contextFd).mode & 0o777) !== 0o700) {
        throw new Error(`external chat context store permissions are unsafe: ${name}`);
      }
    } finally {
      closeSync(contextFd);
    }
  });
}

export function prepareChatContextPublication(input: {
  parentFd: number;
  taskId: string;
  projectId: string;
  slug: string;
  stagingName: string;
  stagingFd: number;
}): void {
  assertChatContextSlug(input.slug);
  assertChatContextStagingName(input.stagingName, input.taskId);
  const root = fstatSync(input.stagingFd);
  const receipt = signChatContextReceipt({
    version: 2,
    phase: "prepared",
    taskId: input.taskId,
    projectId: input.projectId,
    slug: input.slug,
    stagingName: input.stagingName,
    rootDev: String(root.dev),
    rootIno: String(root.ino),
  });
  const existing = readFileAtBoundedResult(
    input.parentFd,
    chatContextReceiptName(input.slug),
    CHAT_CONTEXT_RECEIPT_MAX_BYTES,
  );
  if (existing.kind !== "absent") throw new Error("chat context publication receipt already exists");
  let plantedTargetFd: number | null;
  try {
    plantedTargetFd = openExistingDirectoryChild(input.parentFd, input.slug);
  } catch (error) {
    throw new Error("chat context publish target was planted during initialization", { cause: error });
  }
  if (plantedTargetFd !== null) {
    closeSync(plantedTargetFd);
    throw new Error("chat context publish target was planted during initialization");
  }
  writeFileExclusiveAt(input.parentFd, chatContextReceiptName(input.slug), JSON.stringify(receipt));
}

export function recoverChatContextPublication(input: {
  parentFd: number;
  taskId: string;
  projectId: string;
  slug: string;
}): ChatContextPublicationState {
  const result = readFileAtBoundedResult(
    input.parentFd,
    chatContextReceiptName(input.slug),
    CHAT_CONTEXT_RECEIPT_MAX_BYTES,
  );
  if (result.kind === "absent") return "absent";
  if (result.kind !== "data") throw new Error("chat context publication receipt is unsafe");
  const receipt = parseChatContextReceipt(result.data);
  assertChatContextReceiptIdentity(receipt, input);
  const stagingFd = openExistingDirectoryChild(input.parentFd, receipt.stagingName);
  const finalFd = openExistingDirectoryChild(input.parentFd, input.slug);
  try {
    const stagingMatches = stagingFd !== null && receiptMatchesFd(receipt, stagingFd);
    const finalMatches = finalFd !== null && receiptMatchesFd(receipt, finalFd);
    if (receipt.phase === "published") {
      if (!finalMatches || stagingFd !== null) throw new Error("published chat context receipt does not match disk");
      return "published";
    }
    if (stagingMatches && finalFd === null) return "prepared";
    if (finalMatches && stagingFd === null) {
      writePublishedChatContextReceipt(input.parentFd, receipt);
      return "published";
    }
    throw new Error("prepared chat context receipt does not match staging or final root");
  } finally {
    if (stagingFd !== null) closeSync(stagingFd);
    if (finalFd !== null) closeSync(finalFd);
  }
}

export function hasChatContextPublicationReceipt(parentFd: number, slug: string): boolean {
  const result = readFileAtBoundedResult(parentFd, chatContextReceiptName(slug), CHAT_CONTEXT_RECEIPT_MAX_BYTES);
  if (result.kind === "absent") return false;
  if (result.kind !== "data") throw new Error("chat context publication receipt is unsafe");
  parseChatContextReceipt(result.data);
  return true;
}

export function cleanupOrphanChatContextStaging(
  parentFd: number,
  taskId: string,
  slug: string,
  limits?: ChatContextCleanupLimits,
): boolean {
  assertChatContextSlug(slug);
  if (!isValidUUID(taskId)) throw new Error("invalid chat context staging task id");
  if (hasChatContextPublicationReceipt(parentFd, slug)) return false;
  const finalFd = openExistingDirectoryChild(parentFd, slug);
  if (finalFd !== null) {
    closeSync(finalFd);
    return false;
  }

  const prefix = `.chat-context-init-${taskId}-`;
  const candidates: string[] = [];
  let entries = 0;
  forEachDirectoryNameAt(parentFd, (name) => {
    entries += 1;
    if (entries > CHAT_CONTEXT_ORPHAN_SCAN_MAX_ENTRIES) {
      throw new Error("external chat context store exceeds the orphan-scan entry limit");
    }
    if (!name.startsWith(prefix)) return;
    assertChatContextStagingName(name, taskId);
    candidates.push(name);
    if (candidates.length > 1) {
      throw new Error("chat context orphan staging recovery is ambiguous");
    }
  });
  const candidate = candidates[0];
  if (!candidate) return false;
  const stagingFd = openDirectoryChildFd(parentFd, candidate);
  try {
    const identity = fstatSync(stagingFd);
    clearChatContextDirectoryContentsBounded(stagingFd, { limits });
    assertDirectoryChildBinding(parentFd, candidate, identity);
    removeEmptyDirectoryEntryIfPresent(parentFd, candidate);
    return true;
  } finally {
    closeSync(stagingFd);
  }
}

export function publishPreparedChatContext(input: {
  parentFd: number;
  taskId: string;
  projectId: string;
  slug: string;
  afterPrepare?: () => Promise<void>;
  afterRename?: () => Promise<void>;
}): Promise<void> {
  return publishPreparedChatContextInternal(input);
}

async function publishPreparedChatContextInternal(input: {
  parentFd: number;
  taskId: string;
  projectId: string;
  slug: string;
  afterPrepare?: () => Promise<void>;
  afterRename?: () => Promise<void>;
}): Promise<void> {
  const result = readFileAtBoundedResult(
    input.parentFd,
    chatContextReceiptName(input.slug),
    CHAT_CONTEXT_RECEIPT_MAX_BYTES,
  );
  if (result.kind !== "data") throw new Error("prepared chat context receipt is missing or unsafe");
  const receipt = parseChatContextReceipt(result.data);
  assertChatContextReceiptIdentity(receipt, input);
  if (receipt.phase !== "prepared") throw new Error("chat context publication receipt is not prepared");
  await input.afterPrepare?.();
  const state = recoverChatContextPublication(input);
  if (state === "prepared") {
    renameDirectoryEntryExclusive(input.parentFd, receipt.stagingName, input.parentFd, input.slug);
    await input.afterRename?.();
  } else if (state !== "published") {
    throw new Error("prepared chat context publication cannot be resumed");
  }
  const finalFd = openDirectoryChildFd(input.parentFd, input.slug);
  try {
    if (!receiptMatchesFd(receipt, finalFd)) throw new Error("published chat context root identity changed");
  } finally {
    closeSync(finalFd);
  }
  writePublishedChatContextReceipt(input.parentFd, receipt);
}

export function assertPublishedChatContextReceipt(input: {
  parentFd: number;
  taskId?: string;
  projectId: string;
  slug: string;
  contextFd: number;
}): void {
  const result = readFileAtBoundedResult(
    input.parentFd,
    chatContextReceiptName(input.slug),
    CHAT_CONTEXT_RECEIPT_MAX_BYTES,
  );
  if (result.kind !== "data") throw new Error("initialized chat context provenance is missing or unsafe");
  const receipt = parseChatContextReceipt(result.data);
  assertChatContextReceiptIdentity(receipt, input);
  if (receipt.phase !== "published" || !receiptMatchesFd(receipt, input.contextFd)) {
    throw new Error("initialized chat context provenance does not match the root");
  }
}

export function removePublishedChatContextReceipt(input: {
  parentFd: number;
  taskId: string;
  projectId: string;
  slug: string;
  contextFd: number;
}): void {
  assertPublishedChatContextReceipt(input);
  unlinkFileAt(input.parentFd, chatContextReceiptName(input.slug));
}

export function openExistingDirectoryChild(parentFd: number, childName: string): number | null {
  try {
    return openDirectoryChildFd(parentFd, childName);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function validateCanonicalProjectBinding(artifactsFd: number, cwdPath: string, projectId: string): void {
  let projectsFd: number | null = null;
  let projectFd: number | null = null;
  let claimedFd: number | null = null;
  try {
    projectsFd = openDirectoryChildFd(artifactsFd, "projects");
    projectFd = openDirectoryChildFd(projectsFd, projectId);
    claimedFd = openSync(cwdPath, DIRECTORY_OPEN_FLAGS);
    const claimed = fstatSync(claimedFd);
    const canonical = fstatSync(projectFd);
    if (claimed.dev !== canonical.dev || claimed.ino !== canonical.ino) {
      throw new Error("claimed project workspace changed while resolving chat context");
    }
  } finally {
    if (claimedFd !== null) closeSync(claimedFd);
    if (projectFd !== null) closeSync(projectFd);
    if (projectsFd !== null) closeSync(projectsFd);
  }
}

function chatContextReceiptName(slug: string): string {
  assertChatContextSlug(slug);
  return `.somic-context-${slug}.json`;
}

function chatContextSlugFromReceiptName(name: string): string | null {
  const match = /^\.somic-context-(.+)\.json$/.exec(name);
  if (!match?.[1]) return null;
  assertChatContextSlug(match[1]);
  return match[1];
}

function assertChatContextStagingName(name: string, taskId: string): void {
  if (!name.startsWith(`.chat-context-init-${taskId}-`) || name.includes("/") || name.includes("\\")) {
    throw new Error("invalid chat context staging name");
  }
}

function writePublishedChatContextReceipt(parentFd: number, receipt: ChatContextReceipt): void {
  const published = signChatContextReceipt({
    version: 2,
    phase: "published",
    taskId: receipt.taskId,
    projectId: receipt.projectId,
    slug: receipt.slug,
    stagingName: receipt.stagingName,
    rootDev: receipt.rootDev,
    rootIno: receipt.rootIno,
  });
  writeFileInDirectoryAt(parentFd, chatContextReceiptName(receipt.slug), JSON.stringify(published));
}

function receiptMatchesFd(receipt: ChatContextReceipt, fd: number): boolean {
  const identity = fstatSync(fd);
  return String(identity.dev) === receipt.rootDev && String(identity.ino) === receipt.rootIno;
}

function assertChatContextReceiptIdentity(
  receipt: ChatContextReceipt,
  input: { taskId?: string; projectId: string; slug: string },
): void {
  if (
    (input.taskId !== undefined && receipt.taskId !== input.taskId) ||
    receipt.projectId !== input.projectId ||
    receipt.slug !== input.slug
  ) {
    throw new Error("chat context publication receipt identity does not match");
  }
}

function parseChatContextReceipt(raw: Buffer): ChatContextReceipt {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("chat context publication receipt is invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !hasExactlyKeys(parsed, [
      "version",
      "phase",
      "taskId",
      "projectId",
      "slug",
      "stagingName",
      "rootDev",
      "rootIno",
      "hmacSha256",
    ]) ||
    !("version" in parsed) ||
    parsed.version !== 2 ||
    !("phase" in parsed) ||
    (parsed.phase !== "prepared" && parsed.phase !== "published") ||
    !("taskId" in parsed) ||
    typeof parsed.taskId !== "string" ||
    !isValidUUID(parsed.taskId) ||
    !("projectId" in parsed) ||
    typeof parsed.projectId !== "string" ||
    !isValidUUID(parsed.projectId) ||
    !("slug" in parsed) ||
    typeof parsed.slug !== "string" ||
    !("stagingName" in parsed) ||
    typeof parsed.stagingName !== "string" ||
    !("rootDev" in parsed) ||
    typeof parsed.rootDev !== "string" ||
    !/^\d+$/.test(parsed.rootDev) ||
    !("rootIno" in parsed) ||
    typeof parsed.rootIno !== "string" ||
    !/^\d+$/.test(parsed.rootIno) ||
    !("hmacSha256" in parsed) ||
    typeof parsed.hmacSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.hmacSha256)
  ) {
    throw new Error("chat context publication receipt is invalid");
  }
  assertChatContextSlug(parsed.slug);
  assertChatContextStagingName(parsed.stagingName, parsed.taskId);
  const receipt = parsed as ChatContextReceipt;
  if (
    !verifyChatContextPayloadAuthentication(
      CHAT_CONTEXT_RECEIPT_HKDF_INFO,
      canonicalChatContextReceiptPayload(receipt),
      receipt.hmacSha256,
    )
  ) {
    throw new Error("chat context publication receipt authentication failed");
  }
  return receipt;
}

function signChatContextReceipt(payload: ChatContextReceiptPayload): ChatContextReceipt {
  return {
    ...payload,
    hmacSha256: signChatContextPayload(CHAT_CONTEXT_RECEIPT_HKDF_INFO, canonicalChatContextReceiptPayload(payload)),
  };
}

function canonicalChatContextReceiptPayload(payload: ChatContextReceiptPayload): string {
  return JSON.stringify({
    version: payload.version,
    phase: payload.phase,
    taskId: payload.taskId,
    projectId: payload.projectId,
    slug: payload.slug,
    stagingName: payload.stagingName,
    rootDev: payload.rootDev,
    rootIno: payload.rootIno,
  });
}

function hasExactlyKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
