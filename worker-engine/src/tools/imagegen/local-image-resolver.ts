import { closeSync, lstatSync, openSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DIRECTORY_OPEN_FLAGS,
  type DirectoryBoundedReadResult,
  readFileAtBoundedResult,
} from "@/agent/directory-fd.ts";
import { isStudioOwnedTemporaryPath } from "@/runtime/runner-filesystem-policy.ts";

/**
 * Inline (data URI) image bytes one provider request may carry, summed over
 * every image in it. OpenRouter answers 413 when a Google AI Studio request
 * body passes 20,000,000 bytes (prod, 2026-10-22). The catalog carries no
 * per-provider limit, so every image request holds to that one and keeps
 * 1 MB for the prompt and JSON envelope. HTTPS references are sent as URLs,
 * so only data URIs count.
 */
export const MAX_INLINE_IMAGE_REQUEST_BYTES = 19_000_000;

/**
 * Largest single image, in file bytes, whose data URI (base64 adds a third)
 * still fits one request on its own. Checked before the file is read.
 */
export const MAX_LOCAL_IMAGE_REFERENCE_BYTES = 14_000_000;

/**
 * The env var that carries the turn's own temporary folder (the filesystem
 * policy's `temporaryRoot`, which the agent gets as `$TMPDIR` and `HOME`) to
 * the image tools. The host sets it from the policy (`withImagegenTemporaryRoot`
 * in `agent/providers/sandbox-mcp.ts`); a tool argument never names it.
 */
export const SOMIC_TASK_TMPDIR_ENV = "SOMIC_TASK_TMPDIR";

export type ImageReferenceField = "image_url" | "mask_url" | "reference_images" | "first_frame";

export type InvalidImageReferenceReason =
  | "empty_reference"
  | "unsupported_scheme"
  | "file_url_not_allowed"
  | "path_traversal"
  | "outside_workspace"
  | "missing_file"
  | "not_a_file"
  | "file_too_large"
  | "request_too_large"
  | "unsupported_image_type"
  | "mask_must_be_png";

export interface ResolveProviderImageReferenceOptions {
  cwd: string;
  /**
   * This turn's own temporary folder (`SOMIC_TASK_TMPDIR_ENV`). An absolute
   * path inside it is read like a workspace file: the agent is told to keep
   * helper files such as masks there. Relative paths still start at `cwd`.
   */
  temporaryRoot?: string;
  field: ImageReferenceField;
  requirePng?: boolean;
  maxBytes?: number;
}

interface DetectedImageType {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif";
}

export class InvalidImageReferenceError extends Error {
  readonly kind = "invalid_image_reference" as const;
  readonly field: ImageReferenceField;
  readonly reason: InvalidImageReferenceReason;
  readonly hint: string;

  constructor(
    field: ImageReferenceField,
    reason: InvalidImageReferenceReason,
    hint?: string,
    acceptsTemporaryFiles = false,
  ) {
    super(`Invalid image reference for ${field}: ${reason}`);
    this.name = "InvalidImageReferenceError";
    this.field = field;
    this.reason = reason;
    this.hint = hint ?? imageReferenceHint(field, acceptsTemporaryFiles);
  }
}

/**
 * What a reference may be, in words the agent can act on: it never sees the
 * worker's environment, so the workspace is named as the folder its own
 * relative paths start from, and the temporary folder, when this turn has
 * one, as the `$TMPDIR` its prompt names.
 */
function imageReferenceHint(field: ImageReferenceField, acceptsTemporaryFiles: boolean): string {
  const temporary = acceptsTemporaryFiles ? ", or the full path of a file you wrote under `$TMPDIR`" : "";
  return field === "mask_url"
    ? `Use an HTTPS URL, an image/png data URI, or a PNG path relative to the workspace root${temporary} for masks.`
    : `Use an HTTPS URL, an image data URI, or an image path relative to the workspace root, such as the \`workspace_path\` an earlier image tool returned${temporary}.`;
}

/** One reference as the agent named it and as it will be sent. */
export interface ResolvedImageReference {
  input: string;
  url: string;
}

/**
 * Reject a request whose inline images add up past what one provider request
 * may carry, before anything is sent, with sizes and a way to shrink them.
 */
export function assertInlineImagesFitRequest(
  field: ImageReferenceField,
  references: readonly ResolvedImageReference[],
): void {
  const total = inlineImageRequestBytes(references);
  if (total <= MAX_INLINE_IMAGE_REQUEST_BYTES) return;
  const inline = references
    .map((ref, index) => ({ label: referenceLabel(ref.input, index), bytes: inlineBytes(ref.url) }))
    .filter((ref) => ref.bytes > 0);
  throw new InvalidImageReferenceError(
    field,
    "request_too_large",
    `These images add up to ${megabytes(total)} once encoded for upload (${inline
      .map((ref) => `${ref.label}: ${megabytes(ref.bytes)}`)
      .join(", ")}); one image request carries at most ${megabytes(MAX_INLINE_IMAGE_REQUEST_BYTES)}. ${SHRINK_ADVICE}`,
  );
}

/** Bytes the inline (data URI) images of one request add to its body. */
export function inlineImageRequestBytes(references: readonly ResolvedImageReference[]): number {
  return references.reduce((sum, ref) => sum + inlineBytes(ref.url), 0);
}

function inlineBytes(url: string): number {
  return url.startsWith("data:") ? url.length : 0;
}

const SHRINK_ADVICE =
  'Make smaller copies and retry with them, keeping the originals, e.g. `ffmpeg -y -i "<input>" -vf "scale=2048:2048:force_original_aspect_ratio=decrease" -q:v 2 "<input-stem>-2048.jpg"`. Keep .png when transparency matters, and scale an image and its mask alike; if a copy is still too large, scale lower (e.g. 1536).';

function referenceLabel(input: string, index: number): string {
  return input.trim().startsWith("data:") ? `reference ${index + 1} (data URI)` : input;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function fileTooLarge(
  options: Pick<ResolveProviderImageReferenceOptions, "field">,
  label: string,
  bytes: number | undefined,
  maxBytes: number,
): InvalidImageReferenceError {
  // No size when the file grew past the cap while it was read: there is no stable one to name.
  const size = bytes === undefined ? `more than ${megabytes(maxBytes)}` : megabytes(bytes);
  return new InvalidImageReferenceError(
    options.field,
    "file_too_large",
    `${label}: ${size}; one image may be at most ${megabytes(maxBytes)}. ${SHRINK_ADVICE}`,
  );
}

export async function resolveProviderImageReference(
  input: string,
  options: ResolveProviderImageReferenceOptions,
): Promise<string> {
  const raw = input.trim();
  const maxBytes = options.maxBytes ?? MAX_LOCAL_IMAGE_REFERENCE_BYTES;
  const temporary = await resolveTemporaryRoot(options.temporaryRoot);
  // From here on the temporary folder is the validated one, so no refusal promises a `$TMPDIR` that admits nothing.
  options = { ...options, temporaryRoot: temporary?.spelled };
  if (!raw) throw invalid(options, "empty_reference");

  const dataUri = parseDataImageUri(raw);
  if (dataUri) {
    if (options.requirePng && dataUri.mime !== "image/png") throw invalid(options, "mask_must_be_png");
    const bytes = estimatedBase64Bytes(dataUri.base64);
    if (bytes > maxBytes) throw fileTooLarge(options, "data URI", bytes, maxBytes);
    return raw;
  }
  if (raw.startsWith("data:")) throw invalid(options, "unsupported_image_type");

  const parsedUrl = parseUrl(raw);
  if (parsedUrl) {
    if (parsedUrl.protocol === "https:") {
      if (options.requirePng && hasObviousNonPngExtension(parsedUrl.pathname)) {
        throw invalid(options, "mask_must_be_png");
      }
      return raw;
    }
    if (parsedUrl.protocol === "file:") throw invalid(options, "file_url_not_allowed");
    throw invalid(options, "unsupported_scheme");
  }

  return resolveLocalImagePath(raw, options, temporary, maxBytes);
}

export function invalidImageReferenceToolPayload(error: InvalidImageReferenceError): Record<string, string> {
  return {
    error: error.message,
    error_kind: error.kind,
    field: error.field,
    reason: error.reason,
    hint: error.hint,
  };
}

export function redactImageReferenceForLog(input: string | undefined): string | undefined {
  if (!input) return input;
  const raw = input.trim();
  const dataUri = parseDataImageUri(raw);
  if (dataUri) return `${dataUri.mime};base64,<redacted>`;
  if (raw.startsWith("data:")) return "data:<redacted>";
  const parsedUrl = parseUrl(raw);
  if (parsedUrl) {
    if (parsedUrl.protocol === "file:") return "file://<redacted>";
    if (parsedUrl.protocol === "https:") return `${parsedUrl.origin}${parsedUrl.pathname}`;
    return `${parsedUrl.protocol}//<redacted>`;
  }
  return "<local-image-reference>";
}

export function parseDataImageUri(input: string): { mime: string; base64: string } | null {
  const match = input.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  return { mime: match[1]!.toLowerCase(), base64: match[2]!.replace(/\s+/g, "") };
}

function parseUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

/** The turn's temporary folder as the server spelled it and as its real path; both are needed. */
interface TemporaryRoot {
  /** As the server set it, which is how the prompt names it to the agent. */
  spelled: string;
  /** Its real path, the root a read is anchored at. */
  real: string;
}

/** The plain file a local reference names: the admitted root it is read under, and its path below that root. */
interface LocalReferenceTarget {
  root: string;
  relativePath: string;
}

async function resolveLocalImagePath(
  input: string,
  options: ResolveProviderImageReferenceOptions,
  temporary: TemporaryRoot | null,
  maxBytes: number,
): Promise<string> {
  if (input.includes("\0")) throw invalid(options, "path_traversal");
  // One separator only, as for `output_dir`: the anchored read splits on `\` as well as `/`, so a
  // `\` the admit rule took for part of a name could reach a folder that rule refuses.
  if (input.includes("\\")) {
    throw new InvalidImageReferenceError(
      options.field,
      "path_traversal",
      `${JSON.stringify(input)} contains \`\\\`; use \`/\` between folders. ${imageReferenceHint(options.field, acceptsTemporaryFiles(options))}`,
    );
  }
  if (input.split("/").includes("..")) throw invalid(options, "path_traversal");

  let workspace: string;
  try {
    workspace = await realpath(options.cwd);
  } catch {
    throw invalid(options, "outside_workspace");
  }
  const candidate = isAbsolute(input) ? resolve(input) : resolve(workspace, input);
  const target = admittedTarget(input, candidate, workspace, temporary, options);
  const read = readBelowRoot(target, maxBytes);

  if (read.kind === "absent") throw missingFile(input, options);
  if (read.kind === "untrusted") {
    if (read.reason === "oversized") throw fileTooLarge(options, input, read.size, maxBytes);
    throw unsafeFile(input, candidate, options);
  }

  const bytes = read.data;
  const detected = detectImageType(bytes);
  if (!detected) throw invalid(options, "unsupported_image_type");
  if (options.requirePng && detected.mime !== "image/png") throw invalid(options, "mask_must_be_png");

  return `data:${detected.mime};base64,${bytes.toString("base64")}`;
}

/**
 * The one admit rule for a local reference, decided on the path as named: a
 * path inside the workspace, or, for an absolute input, a path inside the
 * turn's own temporary folder. Inside that folder, whatever Studio keeps there
 * for itself (`isStudioOwnedTemporaryPath`: provider state and output, thin
 * Claude's sessions, Studio's prompt and MCP files, a Cursor HOME's config) is
 * refused even when the workspace would contain it. Everything else is refused.
 * The name alone is enough because the read below follows no symlink and takes
 * no hard link: the file read is the one this path names.
 */
function admittedTarget(
  input: string,
  candidate: string,
  workspace: string,
  temporary: TemporaryRoot | null,
  options: Pick<ResolveProviderImageReferenceOptions, "field" | "temporaryRoot">,
): LocalReferenceTarget {
  const temporaryRoot = temporary
    ? [temporary.real, temporary.spelled].find((root) => isPathInside(root, candidate))
    : undefined;
  if (temporary && temporaryRoot !== undefined) {
    const relativePath = relativeSlashPath(temporaryRoot, candidate);
    if (isStudioOwnedTemporaryPath(relativePath)) {
      throw new InvalidImageReferenceError(
        options.field,
        "outside_workspace",
        `${JSON.stringify(input)} is in a folder Studio keeps for itself inside \`$TMPDIR\`, not one of your files. ${imageReferenceHint(options.field, true)}`,
      );
    }
    if (isAbsolute(input)) return { root: temporary.real, relativePath };
  }
  if (isPathInside(workspace, candidate))
    return { root: workspace, relativePath: relativeSlashPath(workspace, candidate) };
  throw invalid(options, "outside_workspace");
}

/**
 * Reads the target through a descriptor anchored at its admitted root: every
 * folder below the root is opened without following a symlink, and the file is
 * opened the same way, refused when it is not a regular file or has another
 * hard link, and read up to `maxBytes` from that one descriptor
 * (`readFileAtBoundedResult`). A swap of any folder or of the file after the
 * admit decision therefore cannot lead the read anywhere else, and a file that
 * grows past the cap is refused rather than read whole.
 */
function readBelowRoot(target: LocalReferenceTarget, maxBytes: number): DirectoryBoundedReadResult {
  // The root itself is a server-derived real path whose parent the agent cannot write.
  if (target.relativePath === "") return { kind: "untrusted", reason: "unsafe" };
  let rootFd: number;
  try {
    rootFd = openSync(target.root, DIRECTORY_OPEN_FLAGS);
  } catch {
    return { kind: "untrusted", reason: "unsafe" };
  }
  try {
    return readFileAtBoundedResult(rootFd, target.relativePath, maxBytes);
  } catch {
    // A symlinked or non-folder parent (ELOOP/ENOTDIR) or any other open failure: refused, never followed.
    return { kind: "untrusted", reason: "unsafe" };
  } finally {
    closeSync(rootFd);
  }
}

/**
 * The refusal for a path the anchored read would not take. Which words fit is
 * looked up afterwards for the message only; the decision was already made on
 * the descriptor.
 */
function unsafeFile(
  input: string,
  candidate: string,
  options: Pick<ResolveProviderImageReferenceOptions, "field" | "temporaryRoot">,
): InvalidImageReferenceError {
  let isDirectory = false;
  try {
    isDirectory = lstatSync(candidate).isDirectory();
  } catch (error) {
    // The FFI can read back a clobbered errno for a plain ENOENT (#4607): a missing file is named as one.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingFile(input, options);
  }
  if (isDirectory) return invalid(options, "not_a_file");
  return new InvalidImageReferenceError(
    options.field,
    "outside_workspace",
    `${JSON.stringify(input)} is a symbolic link, a hard link, or not a plain file, or a folder on its way is a symbolic link; image tools read only a plain file by its own path. ${imageReferenceHint(options.field, acceptsTemporaryFiles(options))}`,
  );
}

/** Names the reference: with up to three, a bare "missing_file" left the agent guessing which one. */
function missingFile(
  input: string,
  options: Pick<ResolveProviderImageReferenceOptions, "field" | "temporaryRoot">,
): InvalidImageReferenceError {
  return new InvalidImageReferenceError(
    options.field,
    "missing_file",
    `${JSON.stringify(input)} is not a file in the workspace. ${imageReferenceHint(options.field, acceptsTemporaryFiles(options))}`,
  );
}

function relativeSlashPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

/**
 * The turn's temporary folder, or null when the turn has none. The server-set
 * value must already be a normalized absolute path to an existing folder; any
 * other shape admits nothing rather than being repaired.
 */
async function resolveTemporaryRoot(temporaryRoot: string | undefined): Promise<TemporaryRoot | null> {
  if (!temporaryRoot || !isAbsolute(temporaryRoot) || resolve(temporaryRoot) !== temporaryRoot) return null;
  try {
    return { spelled: temporaryRoot, real: await realpath(temporaryRoot) };
  } catch {
    return null;
  }
}

/** Whether refusals may tell the agent `$TMPDIR` works: only once the folder was validated. */
function acceptsTemporaryFiles(options: Pick<ResolveProviderImageReferenceOptions, "temporaryRoot">): boolean {
  return Boolean(options.temporaryRoot);
}

function invalid(
  options: Pick<ResolveProviderImageReferenceOptions, "field" | "temporaryRoot">,
  reason: InvalidImageReferenceReason,
): InvalidImageReferenceError {
  return new InvalidImageReferenceError(options.field, reason, undefined, acceptsTemporaryFiles(options));
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function detectImageType(bytes: Buffer): DetectedImageType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg" };
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return { mime: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp" };
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp" && hasAvifBrand(bytes)) {
    return { mime: "image/avif" };
  }
  return null;
}

const AVIF_BRANDS: ReadonlySet<string> = new Set(["avif", "avis"]);

/**
 * Whether the `ftyp` box names an AVIF brand, as its major brand or as one of
 * its compatible brands (a valid AVIF may lead with `mif1`; HEIC never lists
 * `avif`). Brands past the bytes given are not read.
 */
function hasAvifBrand(bytes: Buffer): boolean {
  const end = Math.min(bytes.readUInt32BE(0), bytes.length);
  for (let at = 8; at + 4 <= end; at += at === 8 ? 8 : 4) {
    if (AVIF_BRANDS.has(bytes.toString("ascii", at, at + 4))) return true;
  }
  return false;
}

function estimatedBase64Bytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function hasObviousNonPngExtension(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".png")) return false;
  return /\.(jpe?g|gif|webp|avif|svg|html?)$/.test(lower);
}
