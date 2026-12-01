import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  DIRECTORY_OPEN_FLAGS,
  type DirectoryBoundRegularFileStat,
  openExistingDirectoryPathAt,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBound,
  writeFileExclusiveInDirectoryAt,
} from "@/agent/directory-fd.ts";
import type { ProjectFileMutationFilesystemProof } from "@/project-files/agent-project-file-organize.ts";

interface WorkspaceMutationAttestationInput {
  operation: "delete" | "restore";
  workspaceRoot: string;
  workspacePath: string;
  sizeBytes: number;
  sha256: string;
  contentPath?: string;
  expectedIdentity?: { dev: string; ino: string };
}

interface WorkspaceCaptureAttestationInput {
  operation?: "capture";
  workspaceRoot: string;
  workspacePath: string;
  maxBytes: number;
  contentPath: string;
}

export interface ProjectWorkspaceFileCaptureProof {
  kind: "workspace_captured";
  workspacePath: string;
  sizeBytes: number;
  sha256: string;
  identity: { dev: string; ino: string };
  attestedBy: "host";
}

/**
 * Exit status of a capture whose file does not exist. The host reads it as "not
 * found" rather than as a failed capture — the same contract the runner's
 * project-file read keeps with its own missing-file status.
 */
export const WORKSPACE_CAPTURE_ABSENT_EXIT_CODE = 44;

/**
 * Exit statuses of a capture the host must refuse with a reason the agent can
 * act on: a link or non-regular file, or a file over the read bound. The same
 * numbers as the runner's project-file read (`runner-rpc.ts`), so both machines
 * report one refusal the same way. Stdout then carries the detail as one
 * `workspace_capture_refused` JSON line.
 */
export const WORKSPACE_CAPTURE_REFUSED_EXIT_CODES = { unsafe: 45, oversized: 46 } as const;

/** Which unsafe leaf it is, so the agent is told what to replace. */
const WORKSPACE_CAPTURE_UNSAFE_KINDS = ["symlink", "hardlink", "not_regular"] as const;
export type WorkspaceCaptureUnsafeKind = (typeof WORKSPACE_CAPTURE_UNSAFE_KINDS)[number];

export type WorkspaceCaptureRefusal =
  | { reason: "oversized"; sizeBytes?: number }
  | { reason: "unsafe"; unsafeKind?: WorkspaceCaptureUnsafeKind };

export class WorkspaceCaptureRefusedError extends Error {
  constructor(readonly refusal: WorkspaceCaptureRefusal) {
    super(
      refusal.reason === "oversized"
        ? "workspace file is over the host capture bound"
        : "workspace file is unsafe for host capture",
    );
    this.name = "WorkspaceCaptureRefusedError";
  }
}

/**
 * The host's read of a refused capture: the exit status names the reason, and
 * the stdout detail is admitted only field by field, so an attestor that wrote
 * no detail (an older sandbox snapshot) still yields the bare reason.
 */
export function parseWorkspaceCaptureRefusal(exitCode: number, stdout: string): WorkspaceCaptureRefusal | null {
  const reason =
    exitCode === WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.oversized
      ? "oversized"
      : exitCode === WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.unsafe
        ? "unsafe"
        : null;
  if (!reason) return null;
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).kind === "workspace_capture_refused"
    ) {
      detail = parsed as Record<string, unknown>;
    }
  } catch {
    // No detail: the reason alone still names the fix.
  }
  if (reason === "oversized") {
    const size = detail.sizeBytes;
    return typeof size === "number" && Number.isSafeInteger(size) && size > 0
      ? { reason, sizeBytes: size }
      : { reason };
  }
  const kind = WORKSPACE_CAPTURE_UNSAFE_KINDS.find((member) => member === detail.unsafeKind);
  return kind ? { reason, unsafeKind: kind } : { reason };
}

/** Names the unsafe leaf for the refusal message only; the refusal itself already stands. */
function unsafeLeafKind(workspaceRoot: string, workspacePath: string): WorkspaceCaptureUnsafeKind | undefined {
  try {
    const stat = lstatSync(join(workspaceRoot, workspacePath));
    if (stat.isSymbolicLink()) return "symlink";
    if (!stat.isFile()) return "not_regular";
    if (stat.nlink > 1) return "hardlink";
  } catch {
    // Gone or unreadable since the refusal: the generic wording stands.
  }
  return undefined;
}

/** `null` when the file does not exist; every other unreadable state throws. */
export function captureProjectWorkspaceFile(
  input: WorkspaceCaptureAttestationInput,
): ProjectWorkspaceFileCaptureProof | null {
  if (
    !input.workspaceRoot.startsWith("/") ||
    !input.workspacePath ||
    input.workspacePath.startsWith("/") ||
    !input.contentPath.startsWith("/")
  ) {
    throw new Error("project-file workspace capture path is invalid");
  }
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1) {
    throw new Error("project-file workspace capture bound is invalid");
  }

  const rootFd = openSync(input.workspaceRoot, DIRECTORY_OPEN_FLAGS);
  try {
    const observed = readFileAtBoundedResult(rootFd, input.workspacePath, input.maxBytes);
    if (observed.kind === "absent") return null;
    if (observed.kind === "untrusted" && observed.reason === "oversized") {
      throw new WorkspaceCaptureRefusedError(
        observed.size === undefined ? { reason: "oversized" } : { reason: "oversized", sizeBytes: observed.size },
      );
    }
    if (observed.kind !== "data") {
      const unsafeKind = unsafeLeafKind(input.workspaceRoot, input.workspacePath);
      throw new WorkspaceCaptureRefusedError(unsafeKind ? { reason: "unsafe", unsafeKind } : { reason: "unsafe" });
    }

    let contentFd: number | null = null;
    let createdContent = false;
    try {
      contentFd = openSync(
        input.contentPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      createdContent = true;
      writeFileSync(contentFd, observed.data);
    } catch (error) {
      if (contentFd !== null) {
        closeSync(contentFd);
        contentFd = null;
      }
      if (createdContent) {
        try {
          unlinkSync(input.contentPath);
        } catch {
          // Best-effort cleanup of the host-created staging leaf.
        }
      }
      throw error;
    } finally {
      if (contentFd !== null) closeSync(contentFd);
    }

    return {
      kind: "workspace_captured",
      workspacePath: input.workspacePath,
      sizeBytes: observed.data.byteLength,
      sha256: createHash("sha256").update(observed.data).digest("hex"),
      identity: { dev: String(observed.identity.dev), ino: String(observed.identity.ino) },
      attestedBy: "host",
    };
  } finally {
    closeSync(rootFd);
  }
}

export function attestProjectFileWorkspaceMutation(
  input: WorkspaceMutationAttestationInput,
): ProjectFileMutationFilesystemProof {
  if (!input.workspaceRoot.startsWith("/") || !input.workspacePath || input.workspacePath.startsWith("/")) {
    throw new Error("project-file workspace attestation path is invalid");
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || !/^[a-f0-9]{64}$/i.test(input.sha256)) {
    throw new Error("project-file workspace attestation fingerprint is invalid");
  }

  const rootFd = openSync(input.workspaceRoot, DIRECTORY_OPEN_FLAGS);
  try {
    const observed = readFileAtBoundedResult(rootFd, input.workspacePath, input.sizeBytes);
    if (input.operation === "delete") {
      // Already gone from the workspace: there is nothing newer to protect, only
      // the Files row goes. The byte match guards against deleting a newer copy,
      // not permission (the agent can already `rm` in its workspace). A
      // compensation delete (identity given) still needs the file.
      if (observed.kind === "absent" && !input.expectedIdentity) {
        return {
          kind: "workspace_deleted",
          workspacePath: input.workspacePath,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256.toLowerCase(),
          afterState: "absent",
          attestedBy: "host",
        };
      }
      if (observed.kind !== "data" || observed.data.byteLength !== input.sizeBytes) {
        throw new Error("workspace file is unavailable for host deletion");
      }
      const sha256 = createHash("sha256").update(observed.data).digest("hex");
      if (sha256 !== input.sha256.toLowerCase()) throw new Error("workspace file changed before host deletion");
      if (
        input.expectedIdentity &&
        (String(observed.identity.dev) !== input.expectedIdentity.dev ||
          String(observed.identity.ino) !== input.expectedIdentity.ino)
      ) {
        throw new Error("workspace file identity changed before host compensation");
      }
      const parentPath = dirname(input.workspacePath);
      const parentFd = openExistingDirectoryPathAt(rootFd, parentPath === "." ? null : parentPath);
      if (parentFd === null) throw new Error("workspace parent is unavailable for host deletion");
      try {
        replaceFileInDirectoryIfBound(parentFd, basename(input.workspacePath), observed.identity, observed.data, null);
      } finally {
        closeSync(parentFd);
      }
      if (readFileAtBoundedResult(rootFd, input.workspacePath, input.sizeBytes).kind !== "absent") {
        throw new Error("workspace deletion did not reach the expected state");
      }
      return {
        kind: "workspace_deleted",
        workspacePath: input.workspacePath,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256.toLowerCase(),
        beforeIdentity: { dev: String(observed.identity.dev), ino: String(observed.identity.ino) },
        afterState: "absent",
        attestedBy: "host",
      };
    }

    if (observed.kind !== "absent") throw new Error("workspace restore target already exists");
    if (!input.contentPath?.startsWith("/")) throw new Error("workspace restore content authority is missing");
    const content = readFileSync(input.contentPath);
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (content.byteLength !== input.sizeBytes || sha256 !== input.sha256.toLowerCase()) {
      throw new Error("workspace restore content does not match the durable fingerprint");
    }
    const parentPath = dirname(input.workspacePath);
    const parentFd = openExistingDirectoryPathAt(rootFd, parentPath === "." ? null : parentPath);
    if (parentFd === null) throw new Error("workspace parent is unavailable for host restore");
    let restored: DirectoryBoundRegularFileStat;
    try {
      restored = writeFileExclusiveInDirectoryAt(parentFd, basename(input.workspacePath), content);
    } finally {
      closeSync(parentFd);
    }
    return {
      kind: "workspace_restored",
      workspacePath: input.workspacePath,
      sizeBytes: input.sizeBytes,
      sha256,
      afterIdentity: { dev: String(restored.dev), ino: String(restored.ino) },
      attestedBy: "host",
    };
  } finally {
    closeSync(rootFd);
  }
}

function parseCliInput(
  encoded: string | undefined,
): WorkspaceMutationAttestationInput | WorkspaceCaptureAttestationInput {
  if (!encoded || encoded.length > 16_384) throw new Error("project-file workspace attestation input is missing");
  const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<string, unknown>;
  if (parsed.operation === "capture") {
    if (
      typeof parsed.workspaceRoot !== "string" ||
      typeof parsed.workspacePath !== "string" ||
      typeof parsed.maxBytes !== "number" ||
      typeof parsed.contentPath !== "string"
    ) {
      throw new Error("project-file workspace capture input is invalid");
    }
    return {
      operation: "capture",
      workspaceRoot: parsed.workspaceRoot,
      workspacePath: parsed.workspacePath,
      maxBytes: parsed.maxBytes,
      contentPath: parsed.contentPath,
    };
  }
  if (
    (parsed.operation !== "delete" && parsed.operation !== "restore") ||
    typeof parsed.workspaceRoot !== "string" ||
    typeof parsed.workspacePath !== "string" ||
    typeof parsed.sizeBytes !== "number" ||
    typeof parsed.sha256 !== "string"
  ) {
    throw new Error("project-file workspace attestation input is invalid");
  }
  const rawIdentity =
    parsed.expectedIdentity && typeof parsed.expectedIdentity === "object"
      ? (parsed.expectedIdentity as Record<string, unknown>)
      : null;
  const expectedIdentity =
    rawIdentity && typeof rawIdentity.dev === "string" && typeof rawIdentity.ino === "string"
      ? { dev: rawIdentity.dev, ino: rawIdentity.ino }
      : null;
  return {
    operation: parsed.operation,
    workspaceRoot: parsed.workspaceRoot,
    workspacePath: parsed.workspacePath,
    sizeBytes: parsed.sizeBytes,
    sha256: parsed.sha256,
    ...(typeof parsed.contentPath === "string" ? { contentPath: parsed.contentPath } : {}),
    ...(expectedIdentity ? { expectedIdentity } : {}),
  };
}

/** The CLI's whole outcome: one stdout line and its exit status. */
function runWorkspaceAttestorCli(encoded: string | undefined): { stdout: string; exitCode: number } {
  const input = parseCliInput(encoded);
  try {
    const proof = "maxBytes" in input ? captureProjectWorkspaceFile(input) : attestProjectFileWorkspaceMutation(input);
    if (proof === null) return { stdout: "", exitCode: WORKSPACE_CAPTURE_ABSENT_EXIT_CODE };
    return { stdout: `${JSON.stringify(proof)}\n`, exitCode: 0 };
  } catch (error) {
    if (!(error instanceof WorkspaceCaptureRefusedError)) throw error;
    return {
      stdout: `${JSON.stringify({ kind: "workspace_capture_refused", ...error.refusal })}\n`,
      exitCode: WORKSPACE_CAPTURE_REFUSED_EXIT_CODES[error.refusal.reason],
    };
  }
}

if (import.meta.main) {
  const outcome = runWorkspaceAttestorCli(process.argv[2]);
  // exitCode, not exit(): the line must reach the pipe before the process ends.
  if (outcome.stdout) process.stdout.write(outcome.stdout);
  process.exitCode = outcome.exitCode;
}
