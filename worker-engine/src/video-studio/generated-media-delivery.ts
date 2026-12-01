/** Shared host/sandbox installation boundary; contains no DB or storage credentials. */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { WorkerError } from "@/shared/errors.ts";
import {
  prepareImageOutputStorage,
  verifyPreparedImageOutputStorage,
  writeImageThroughAnchoredDirectory,
} from "@/tools/imagegen/output-directory.ts";
import {
  type GeneratedMediaReceipt,
  parseGeneratedMediaReceipt,
  VIDEO_STUDIO_READ_RESULT_ACTION,
  VIDEO_STUDIO_RESULT_HEADER,
} from "./agent-broker-contract.ts";

export async function readGeneratedMediaBytes(
  stream: ReadableStream<Uint8Array>,
  rawReceipt: GeneratedMediaReceipt,
): Promise<Buffer> {
  const receipt = parseGeneratedMediaReceipt(rawReceipt);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 60_000);
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > receipt.size_bytes) throw new Error("Generated media transfer exceeds its accepted size");
      chunks.push(next.value);
    }
    if (timedOut || size !== receipt.size_bytes) throw new Error("Generated media transfer is incomplete");
    const bytes = Buffer.concat(chunks, size);
    if (createHash("sha256").update(bytes).digest("hex") !== receipt.sha256)
      throw new Error("Generated media checksum mismatch");
    return bytes;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function installGeneratedMedia(
  workspaceCwd: string,
  rawReceipt: GeneratedMediaReceipt,
  bytes: Buffer,
): Promise<void> {
  const receipt = parseGeneratedMediaReceipt(rawReceipt);
  if (!workspaceCwd?.startsWith("/")) throw new Error("Generated media workspace authority is missing");
  if (bytes.length !== receipt.size_bytes || createHash("sha256").update(bytes).digest("hex") !== receipt.sha256) {
    throw new Error("Generated media bytes do not match the accepted result");
  }
  const { root, outputDir } = await prepareTakeDirectory(workspaceCwd, receipt);
  try {
    await writeImageThroughAnchoredDirectory(root, outputDir, basename(receipt.file_path), bytes, {});
  } catch (error) {
    // On a project VM the Drive is this workspace, and the worker already placed the
    // accepted take there (`completeCanonicalGeneration`). Those exact bytes are the
    // delivery; any other file at the path is never replaced.
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !(await holdsAcceptedBytes(join(root, receipt.file_path), receipt))
    )
      throw error;
  }
}

/** The take's verified output directory inside the workspace (created when missing). */
async function prepareTakeDirectory(workspaceCwd: string, receipt: GeneratedMediaReceipt) {
  if (!workspaceCwd?.startsWith("/")) throw new Error("Generated media workspace authority is missing");
  const outputDir = dirname(receipt.file_path);
  const prepared = await prepareImageOutputStorage(outputDir, workspaceCwd);
  // The generic helper permits canonical in-tree aliases. A job's accepted path is
  // immutable, so an alias must not silently change where this result is installed.
  if (prepared.baseUrl !== outputDir) throw new Error("Generated media directory is an alias");
  const root = await verifyPreparedImageOutputStorage(prepared);
  if (!root) throw new Error("Generated media workspace authority is missing");
  return { root, outputDir };
}

/**
 * True when the worker's Drive placement already put this exact take in the
 * workspace, so the sandbox client need not download it through the broker.
 */
async function isGeneratedMediaInstalled(workspaceCwd: string, rawReceipt: GeneratedMediaReceipt): Promise<boolean> {
  const receipt = parseGeneratedMediaReceipt(rawReceipt);
  const { root } = await prepareTakeDirectory(workspaceCwd, receipt);
  return holdsAcceptedBytes(join(root, receipt.file_path), receipt);
}

/** The path is a regular file (never a symlink) whose bytes are exactly the accepted result. */
async function holdsAcceptedBytes(path: string, receipt: GeneratedMediaReceipt): Promise<boolean> {
  // O_NONBLOCK: a FIFO at the path must not hang the open; `isFile` then rejects it.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return false;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== receipt.size_bytes) return false;
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest("hex") === receipt.sha256;
  } finally {
    await file.close();
  }
}

/** Only a code (`EEXIST`, `VIDEO_RESULT_UNAVAILABLE`) crosses to the agent: a message could name a storage key. */
function failureCode(cause: unknown): string | null {
  if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) return cause.name;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : null;
}

/**
 * A failed copy into this turn's workspace. The take is already in Files (the
 * receipt only exists for a completed job with an active Files row), so the
 * agent is told where it is instead of buying it again.
 */
export function generatedMediaDeliveryFailure(
  receipt: GeneratedMediaReceipt,
  cause?: unknown,
): Record<string, unknown> {
  const code = failureCode(cause);
  return {
    error: "generated_media_delivery_failed",
    message: `Generation completed and the result is saved in the project's Files at ${receipt.file_path}, but it could not be copied into this turn's workspace. Do not generate it again: tell the user it is in Files.`,
    job_id: receipt.job_id,
    file_id: receipt.file_id,
    version_id: receipt.version_id,
    file_path: receipt.file_path,
    ...(code ? { delivery_error_code: code } : {}),
  };
}

export class GeneratedMediaDeliveryError extends WorkerError {
  constructor(
    readonly receipt: GeneratedMediaReceipt,
    override readonly cause?: unknown,
  ) {
    super(
      "Generation completed but delivery failed; do not regenerate to repair delivery",
      "VIDEO_RESULT_DELIVERY_FAILED",
      502,
    );
  }
  override toJSON() {
    return { ...super.toJSON(), ...generatedMediaDeliveryFailure(this.receipt, this.cause) };
  }
}

/** The thin client supplies only trusted startup context, never model-authored destinations. */
export async function deliverBrokerGeneratedMedia(
  receipt: GeneratedMediaReceipt,
  context: {
    brokerUrl: string;
    brokerToken: string;
    sessionId: string;
    workspaceCwd: string;
  },
): Promise<void> {
  // On a project VM the take is usually there already; skip the download.
  if (await isGeneratedMediaInstalled(context.workspaceCwd, receipt)) return;
  const { job_id, file_id, version_id } = receipt;
  const response = await fetch(context.brokerUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${context.brokerToken}`,
      ...runtimeProxySessionHeaders(context.sessionId),
    },
    body: JSON.stringify({ action: VIDEO_STUDIO_READ_RESULT_ACTION, input: { job_id, file_id, version_id } }),
    signal: AbortSignal.timeout(60_000),
  });
  try {
    if (!response.ok || !response.body) throw new Error("Accepted media transfer failed");
    const transferred = parseGeneratedMediaReceipt(
      JSON.parse(response.headers.get(VIDEO_STUDIO_RESULT_HEADER) ?? "null"),
    );
    if (JSON.stringify(transferred) !== JSON.stringify(parseGeneratedMediaReceipt(receipt)))
      throw new Error("Accepted media identity changed");
    const bytes = await readGeneratedMediaBytes(response.body, receipt);
    await installGeneratedMedia(context.workspaceCwd, receipt, bytes);
  } finally {
    if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}
