import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { mimeTypeForPath } from "../shared/media-kind.ts";
import {
  isPublishBundleTextContentType,
  PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION,
  PUBLISH_BUNDLE_DIGEST_ALGORITHM,
  PUBLISH_BUNDLE_MANIFEST_VERSION,
  PUBLISH_BUNDLE_MAX_FILE_BYTES,
  PUBLISH_BUNDLE_MAX_FILES,
  PUBLISH_BUNDLE_MAX_PATH_BYTES,
  PUBLISH_BUNDLE_MAX_TOTAL_BYTES,
  type PublishBundleContentType,
  type PublishBundleErrorCode,
} from "./constants.ts";

const MANIFEST_FIELDS = new Set(["schema_version", "files"]);
const MANIFEST_FILE_FIELDS = new Set(["path", "content_type", "size_bytes", "sha256"]);
const LOWERCASE_SHA256_PATTERN = /^[a-f0-9]{64}$/;
// Paths are published under the author's own spelling: capitals, spaces and
// non-Latin letters are fine, and a URL carries them percent-encoded. Refused is
// only what a URL or a filesystem cannot carry faithfully: control and format
// characters, URL delimiters (? # %), an ampersand (HTML reads
// src="logo&copy;.svg" as logo©.svg), characters Windows refuses in a file
// name (: * < > " |), and whitespace a browser trims off an attribute value. A
// leading dot stays refused so hidden files such as .env never reach a public
// bundle. Case-only twins are caught by the collision key, not by this rule.
const UNPUBLISHABLE_PATH_CHARACTER = /[\p{C}?#%&:*<>"|]/u;
const UNPUBLISHABLE_PATH_SEGMENT = /^[.\s]|\s$/u;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-z]:[\\/]/i;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type PublishBundlePathPolicyErrorCode = Extract<
  PublishBundleErrorCode,
  | "MANIFEST_FILE_PATH_INVALID"
  | "MANIFEST_FILE_PATH_EMPTY"
  | "MANIFEST_FILE_PATH_ABSOLUTE"
  | "MANIFEST_FILE_PATH_TRAVERSAL"
  | "MANIFEST_FILE_PATH_DOT_SEGMENT"
  | "MANIFEST_FILE_PATH_EMPTY_SEGMENT"
  | "MANIFEST_FILE_PATH_BACKSLASH"
  | "MANIFEST_FILE_PATH_TOO_LONG"
  | "MANIFEST_FILE_PATH_NON_CANONICAL"
  | "MANIFEST_FILE_EXTENSION_UNSUPPORTED"
>;

export type PublishBundlePathErrorCode = Exclude<
  PublishBundlePathPolicyErrorCode,
  "MANIFEST_FILE_EXTENSION_UNSUPPORTED"
>;

export interface PublishBundleManifestFileInput {
  path: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
}

export interface PublishBundleManifestInput {
  schema_version: number;
  files: PublishBundleManifestFileInput[];
}

interface ValidatedPublishBundleFile {
  path: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export interface ValidatedPublishBundleManifest {
  schemaVersion: typeof PUBLISH_BUNDLE_MANIFEST_VERSION;
  files: ValidatedPublishBundleFile[];
}

export interface PublishBundleValidationError {
  code: PublishBundleErrorCode;
  field: string;
  reason: string;
  hint: string;
}

export type PublishBundleValidationResult =
  | {
      ok: true;
      manifest: ValidatedPublishBundleManifest;
      bundleDigest: string;
    }
  | {
      ok: false;
      errors: PublishBundleValidationError[];
    };

/** The content type a bundle file must declare, or undefined when the bundle refuses that file type. */
export type PublishBundleContentTypeForPath = (path: string) => string | undefined;

interface ValidatePublishBundleManifestOptions {
  bundleRoot: string;
  manifest: unknown;
  /** Defaults to the closed allowlist; a Gallery frozen copy passes `galleryBundleContentTypeForPath`. */
  contentTypeForPath?: PublishBundleContentTypeForPath;
}

interface ParsedManifestFile extends ValidatedPublishBundleFile {
  inputIndex: number;
}

interface ScannedBundleFile {
  absolutePath: string;
  sizeBytes: number;
}

interface ScanState {
  files: Map<string, ScannedBundleFile>;
  errors: PublishBundleValidationError[];
  fileCount: number;
  totalBytes: number;
  stopped: boolean;
}

const ERROR_DETAILS: Record<PublishBundleErrorCode, { reason: string; hint: string }> = {
  MANIFEST_NOT_OBJECT: {
    reason: "Manifest must be a plain object.",
    hint: "Provide one object with schema_version and files.",
  },
  MANIFEST_UNKNOWN_FIELD: {
    reason: "Manifest contains an unknown field.",
    hint: "Remove fields outside the versioned contract.",
  },
  MANIFEST_VERSION_UNSUPPORTED: {
    reason: "Manifest schema version is unsupported.",
    hint: `Use schema_version ${PUBLISH_BUNDLE_MANIFEST_VERSION}.`,
  },
  MANIFEST_FILES_INVALID: {
    reason: "Manifest files must be an array.",
    hint: "Provide a non-empty files array.",
  },
  MANIFEST_FILES_EMPTY: {
    reason: "Manifest files must not be empty.",
    hint: "Declare at least one bundle file.",
  },
  MANIFEST_FILE_COUNT_EXCEEDED: {
    reason: "Manifest declares too many files.",
    hint: `Declare at most ${PUBLISH_BUNDLE_MAX_FILES} files.`,
  },
  MANIFEST_FILE_NOT_OBJECT: {
    reason: "Manifest file entry must be a plain object.",
    hint: "Provide path, content_type, size_bytes, and sha256.",
  },
  MANIFEST_FILE_UNKNOWN_FIELD: {
    reason: "Manifest file entry contains an unknown field.",
    hint: "Remove fields outside the versioned file contract.",
  },
  MANIFEST_FILE_PATH_INVALID: {
    reason: "Manifest file path must be a string.",
    hint: "Use a canonical bundle-relative path.",
  },
  MANIFEST_FILE_PATH_EMPTY: {
    reason: "Manifest file path must not be empty.",
    hint: "Use a canonical bundle-relative path.",
  },
  MANIFEST_FILE_PATH_ABSOLUTE: {
    reason: "Manifest file path must be relative.",
    hint: "Remove the filesystem root or drive prefix.",
  },
  MANIFEST_FILE_PATH_TRAVERSAL: {
    reason: "Manifest file path contains traversal.",
    hint: "Remove every parent-directory segment.",
  },
  MANIFEST_FILE_PATH_DOT_SEGMENT: {
    reason: "Manifest file path contains a dot segment.",
    hint: "Remove every current-directory segment.",
  },
  MANIFEST_FILE_PATH_EMPTY_SEGMENT: {
    reason: "Manifest file path contains an empty segment.",
    hint: "Use exactly one slash between path segments.",
  },
  MANIFEST_FILE_PATH_BACKSLASH: {
    reason: "Manifest file path contains a backslash.",
    hint: "Use POSIX forward slashes.",
  },
  MANIFEST_FILE_PATH_TOO_LONG: {
    reason: "Manifest file path exceeds the byte limit.",
    hint: `Use at most ${PUBLISH_BUNDLE_MAX_PATH_BYTES} UTF-8 bytes.`,
  },
  MANIFEST_FILE_PATH_NON_CANONICAL: {
    reason: "Manifest file path contains a character a published URL or file name cannot carry.",
    hint: 'Avoid control characters, ? # % & : * < > " |, a leading dot, and leading or trailing spaces; use NFC Unicode.',
  },
  MANIFEST_FILE_PATH_COLLISION: {
    reason: "Manifest file paths collide after normalization and case folding.",
    hint: "Keep exactly one canonical spelling for each path.",
  },
  MANIFEST_FILE_EXTENSION_UNSUPPORTED: {
    reason: "Manifest file extension is not allowed.",
    hint: "Use HTML, CSS, JSON, plain text, or Markdown.",
  },
  MANIFEST_FILE_MIME_UNSUPPORTED: {
    reason: "Manifest content type is not allowed.",
    hint: "Use a content type from the versioned allowlist.",
  },
  MANIFEST_FILE_MIME_MISMATCH: {
    reason: "Manifest content type does not match the file extension.",
    hint: "Declare the exact allowlisted content type for the path.",
  },
  MANIFEST_FILE_SIZE_INVALID: {
    reason: "Manifest file size must be a positive safe integer.",
    hint: "Declare the exact positive byte length.",
  },
  MANIFEST_FILE_SIZE_EXCEEDED: {
    reason: "Manifest file size exceeds the per-file limit.",
    hint: `Keep each file at or below ${PUBLISH_BUNDLE_MAX_FILE_BYTES} bytes.`,
  },
  MANIFEST_FILE_HASH_INVALID: {
    reason: "Manifest file hash must be lowercase SHA-256.",
    hint: "Declare exactly 64 lowercase hexadecimal characters.",
  },
  MANIFEST_TOTAL_SIZE_EXCEEDED: {
    reason: "Manifest aggregate size exceeds the bundle limit.",
    hint: `Keep declared bytes at or below ${PUBLISH_BUNDLE_MAX_TOTAL_BYTES}.`,
  },
  BUNDLE_ROOT_INVALID: {
    reason: "Bundle root must be a real directory.",
    hint: "Provide a readable non-symlink directory.",
  },
  BUNDLE_ROOT_UNREADABLE: {
    reason: "Bundle root could not be read.",
    hint: "Make the complete bundle directory readable.",
  },
  BUNDLE_PATH_SYMLINK: {
    reason: "Bundle contains a symlinked path component.",
    hint: "Replace symlinks with regular directories and files.",
  },
  BUNDLE_PATH_NOT_REGULAR: {
    reason: "Bundle contains an unsupported filesystem entry.",
    hint: "Keep only regular files beneath regular directories.",
  },
  BUNDLE_FILE_COUNT_EXCEEDED: {
    reason: "Bundle contains too many regular files.",
    hint: `Keep at most ${PUBLISH_BUNDLE_MAX_FILES} files.`,
  },
  BUNDLE_TOTAL_SIZE_EXCEEDED: {
    reason: "Bundle bytes exceed the aggregate limit.",
    hint: `Keep actual bytes at or below ${PUBLISH_BUNDLE_MAX_TOTAL_BYTES}.`,
  },
  BUNDLE_FILE_MISSING: {
    reason: "A declared bundle file is missing.",
    hint: "Add the exact declared regular file.",
  },
  BUNDLE_EXTRA_FILE: {
    reason: "Bundle contains a regular file not declared by the manifest.",
    hint: "Remove unlisted files or declare them.",
  },
  BUNDLE_FILE_SIZE_MISMATCH: {
    reason: "Actual file size does not match the manifest.",
    hint: "Regenerate the manifest from the final bytes.",
  },
  BUNDLE_FILE_HASH_MISMATCH: {
    reason: "Actual file SHA-256 does not match the manifest.",
    hint: "Regenerate the manifest from the final bytes.",
  },
  BUNDLE_FILE_INVALID_UTF8: {
    reason: "Bundle text file is not valid UTF-8.",
    hint: "Encode every allowed file as valid UTF-8.",
  },
  BUNDLE_FILE_READ_FAILED: {
    reason: "A declared bundle file could not be read.",
    hint: "Make the complete regular file readable.",
  },
};

export async function validatePublishBundleManifest(
  options: ValidatePublishBundleManifestOptions,
): Promise<PublishBundleValidationResult> {
  const parsed = parseManifest(options.manifest, options.contentTypeForPath ?? publishBundleContentTypeForPath);
  if (!parsed.ok) return parsed;

  const manifest = parsed.manifest;
  const indexByPath = new Map(manifest.files.map((file) => [file.path, file.inputIndex]));
  const scan = await scanBundleRoot(options.bundleRoot, indexByPath);
  const errors = [...scan.errors];

  if (!scan.stopped) {
    const declaredPaths = new Set(manifest.files.map((file) => file.path));
    if ([...scan.files.keys()].some((path) => !declaredPaths.has(path))) {
      errors.push(validationError("BUNDLE_EXTRA_FILE", "$bundle"));
    }

    for (const file of manifest.files) {
      const scanned = scan.files.get(file.path);
      const field = `files[${file.inputIndex}]`;
      if (!scanned) {
        errors.push(validationError("BUNDLE_FILE_MISSING", field));
        continue;
      }
      if (scanned.sizeBytes !== file.sizeBytes) {
        errors.push(validationError("BUNDLE_FILE_SIZE_MISMATCH", field));
        continue;
      }

      let bytes: Uint8Array;
      try {
        bytes = await readFile(scanned.absolutePath);
      } catch {
        errors.push(validationError("BUNDLE_FILE_READ_FAILED", field));
        continue;
      }
      if (bytes.byteLength !== file.sizeBytes) {
        errors.push(validationError("BUNDLE_FILE_SIZE_MISMATCH", field));
        continue;
      }
      if (isPublishBundleTextContentType(file.contentType)) {
        try {
          UTF8_DECODER.decode(bytes);
        } catch {
          errors.push(validationError("BUNDLE_FILE_INVALID_UTF8", field));
        }
      }
      if (digest(bytes) !== file.sha256) {
        errors.push(validationError("BUNDLE_FILE_HASH_MISMATCH", field));
      }
    }
  }

  if (errors.length > 0) return failed(errors);

  const validatedManifest: ValidatedPublishBundleManifest = {
    schemaVersion: PUBLISH_BUNDLE_MANIFEST_VERSION,
    files: manifest.files.map(({ inputIndex: _inputIndex, ...file }) => file),
  };
  return {
    ok: true,
    manifest: validatedManifest,
    bundleDigest: digest(canonicalManifestBytes(validatedManifest)),
  };
}

function parseManifest(
  raw: unknown,
  contentTypeForPath: PublishBundleContentTypeForPath,
):
  | { ok: true; manifest: { schemaVersion: typeof PUBLISH_BUNDLE_MANIFEST_VERSION; files: ParsedManifestFile[] } }
  | { ok: false; errors: PublishBundleValidationError[] } {
  if (!isPlainObject(raw)) {
    return failed([validationError("MANIFEST_NOT_OBJECT", "$")]);
  }

  const errors: PublishBundleValidationError[] = [];
  collectUnknownFields(raw, MANIFEST_FIELDS, "", "MANIFEST_UNKNOWN_FIELD", errors);
  if (raw.schema_version !== PUBLISH_BUNDLE_MANIFEST_VERSION) {
    errors.push(validationError("MANIFEST_VERSION_UNSUPPORTED", "schema_version"));
  }
  if (!Array.isArray(raw.files)) {
    errors.push(validationError("MANIFEST_FILES_INVALID", "files"));
    return failed(errors);
  }
  if (raw.files.length === 0) {
    errors.push(validationError("MANIFEST_FILES_EMPTY", "files"));
  }
  if (raw.files.length > PUBLISH_BUNDLE_MAX_FILES) {
    errors.push(validationError("MANIFEST_FILE_COUNT_EXCEEDED", "files"));
  }

  const parsedFiles: ParsedManifestFile[] = [];
  const collisionIndexes = new Map<string, number>();
  let totalBytes = 0;
  for (const [index, rawFile] of raw.files.slice(0, PUBLISH_BUNDLE_MAX_FILES + 1).entries()) {
    const parsedFile = parseManifestFile(rawFile, index, collisionIndexes, errors, contentTypeForPath);
    if (!parsedFile) continue;
    parsedFiles.push(parsedFile);
    totalBytes += parsedFile.sizeBytes;
  }
  if (totalBytes > PUBLISH_BUNDLE_MAX_TOTAL_BYTES) {
    errors.push(validationError("MANIFEST_TOTAL_SIZE_EXCEEDED", "files"));
  }

  if (errors.length > 0) return failed(errors);
  parsedFiles.sort((left, right) => compareStrings(left.path, right.path));
  return {
    ok: true,
    manifest: {
      schemaVersion: PUBLISH_BUNDLE_MANIFEST_VERSION,
      files: parsedFiles,
    },
  };
}

function parseManifestFile(
  raw: unknown,
  index: number,
  collisionIndexes: Map<string, number>,
  errors: PublishBundleValidationError[],
  contentTypeForPath: PublishBundleContentTypeForPath,
): ParsedManifestFile | null {
  const field = `files[${index}]`;
  if (!isPlainObject(raw)) {
    errors.push(validationError("MANIFEST_FILE_NOT_OBJECT", field));
    return null;
  }
  collectUnknownFields(raw, MANIFEST_FILE_FIELDS, `${field}.`, "MANIFEST_FILE_UNKNOWN_FIELD", errors);

  const path = raw.path;
  const pathPolicyErrors = publishBundlePathPolicyErrors(path, contentTypeForPath);
  for (const code of pathPolicyErrors) {
    errors.push(validationError(code, `${field}.path`));
  }
  const pathValid = !pathPolicyErrors.some((code) => code !== "MANIFEST_FILE_EXTENSION_UNSUPPORTED");
  if (typeof path === "string") {
    const collisionKey = publishBundlePathCollisionKey(path);
    if (collisionIndexes.has(collisionKey)) {
      errors.push(validationError("MANIFEST_FILE_PATH_COLLISION", `${field}.path`));
    } else {
      collisionIndexes.set(collisionKey, index);
    }
  }

  const expectedContentType = typeof path === "string" ? contentTypeForPath(path) : undefined;
  const contentType = raw.content_type;
  const contentTypeValid =
    typeof contentType === "string" && (contentType === expectedContentType || isPublishBundleContentType(contentType));
  if (!contentTypeValid) {
    errors.push(validationError("MANIFEST_FILE_MIME_UNSUPPORTED", `${field}.content_type`));
  } else if (expectedContentType && contentType !== expectedContentType) {
    errors.push(validationError("MANIFEST_FILE_MIME_MISMATCH", `${field}.content_type`));
  }

  const sizeBytes = raw.size_bytes;
  const sizeValid = typeof sizeBytes === "number" && Number.isSafeInteger(sizeBytes) && sizeBytes > 0;
  if (!sizeValid) {
    errors.push(validationError("MANIFEST_FILE_SIZE_INVALID", `${field}.size_bytes`));
  } else if (sizeBytes > PUBLISH_BUNDLE_MAX_FILE_BYTES) {
    errors.push(validationError("MANIFEST_FILE_SIZE_EXCEEDED", `${field}.size_bytes`));
  }

  const sha256 = raw.sha256;
  const hashValid = typeof sha256 === "string" && LOWERCASE_SHA256_PATTERN.test(sha256);
  if (!hashValid) {
    errors.push(validationError("MANIFEST_FILE_HASH_INVALID", `${field}.sha256`));
  }

  if (
    !pathValid ||
    typeof path !== "string" ||
    !expectedContentType ||
    !contentTypeValid ||
    contentType !== expectedContentType ||
    !sizeValid ||
    sizeBytes > PUBLISH_BUNDLE_MAX_FILE_BYTES ||
    !hashValid
  ) {
    return null;
  }

  return {
    inputIndex: index,
    path,
    contentType,
    sizeBytes,
    sha256,
  };
}

/**
 * Shared lexical path policy for bundle producers and the final manifest
 * validator. Admission checks use this before creating durable records, so a
 * path cannot pass one boundary and fail later with a generic activation error.
 */
export function publishBundlePathPolicyErrors(
  raw: unknown,
  contentTypeForPath: PublishBundleContentTypeForPath = publishBundleContentTypeForPath,
): PublishBundlePathPolicyErrorCode[] {
  const errors: PublishBundlePathPolicyErrorCode[] = [];
  const pathError = publishBundlePathError(raw);
  if (pathError) errors.push(pathError);
  if (typeof raw === "string" && !contentTypeForPath(raw)) {
    errors.push("MANIFEST_FILE_EXTENSION_UNSUPPORTED");
  }
  return errors;
}

/** The lexical path rule alone, for a producer that accepts every file type (Gallery). */
export function publishBundlePathError(raw: unknown): PublishBundlePathErrorCode | null {
  if (typeof raw !== "string") {
    return "MANIFEST_FILE_PATH_INVALID";
  }
  if (raw.length === 0) {
    return "MANIFEST_FILE_PATH_EMPTY";
  }
  if (raw.startsWith("/") || WINDOWS_ABSOLUTE_PATH_PATTERN.test(raw)) {
    return "MANIFEST_FILE_PATH_ABSOLUTE";
  }
  const segments = raw.split("/");
  if (segments.includes("..")) {
    return "MANIFEST_FILE_PATH_TRAVERSAL";
  }
  if (segments.includes(".")) {
    return "MANIFEST_FILE_PATH_DOT_SEGMENT";
  }
  if (segments.includes("")) {
    return "MANIFEST_FILE_PATH_EMPTY_SEGMENT";
  }
  if (raw.includes("\\")) {
    return "MANIFEST_FILE_PATH_BACKSLASH";
  }
  if (Buffer.byteLength(raw, "utf8") > PUBLISH_BUNDLE_MAX_PATH_BYTES) {
    return "MANIFEST_FILE_PATH_TOO_LONG";
  }
  if (
    UNPUBLISHABLE_PATH_CHARACTER.test(raw) ||
    segments.some((segment) => UNPUBLISHABLE_PATH_SEGMENT.test(segment)) ||
    raw.normalize("NFC") !== raw
  ) {
    return "MANIFEST_FILE_PATH_NON_CANONICAL";
  }
  return null;
}

/**
 * Two paths with the same key would be one file on a case-insensitive
 * filesystem (macOS, Windows), so a bundle may hold only one of them.
 * Upper-then-lower approximates Unicode case folding: lowercasing alone keeps
 * ς/σ and ß/ss apart although such a filesystem folds them together. Where it
 * over-folds (ı and i), a submission is refused, never overwritten.
 */
export function publishBundlePathCollisionKey(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

async function scanBundleRoot(bundleRoot: string, indexByPath: Map<string, number>): Promise<ScanState> {
  const state: ScanState = {
    files: new Map(),
    errors: [],
    fileCount: 0,
    totalBytes: 0,
    stopped: false,
  };

  let rootStats: Stats;
  try {
    rootStats = await lstat(bundleRoot);
  } catch {
    state.errors.push(validationError("BUNDLE_ROOT_UNREADABLE", "$bundle"));
    state.stopped = true;
    return state;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    state.errors.push(
      validationError(rootStats.isSymbolicLink() ? "BUNDLE_PATH_SYMLINK" : "BUNDLE_ROOT_INVALID", "$bundle"),
    );
    state.stopped = true;
    return state;
  }

  await scanDirectory(bundleRoot, "", indexByPath, state);
  return state;
}

async function scanDirectory(
  bundleRoot: string,
  relativeDirectory: string,
  indexByPath: Map<string, number>,
  state: ScanState,
): Promise<void> {
  if (state.stopped) return;

  let entries: Dirent[];
  try {
    entries = await readdir(join(bundleRoot, relativeDirectory), { withFileTypes: true });
  } catch {
    state.errors.push(validationError("BUNDLE_ROOT_UNREADABLE", "$bundle"));
    state.stopped = true;
    return;
  }

  entries.sort((left, right) => compareStrings(left.name, right.name));
  for (const entry of entries) {
    if (state.stopped) return;
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    const absolutePath = join(bundleRoot, relativePath);
    let stats: Stats;
    try {
      stats = await lstat(absolutePath);
    } catch {
      state.errors.push(validationError("BUNDLE_FILE_READ_FAILED", fieldForPath(relativePath, indexByPath)));
      continue;
    }
    if (stats.isSymbolicLink()) {
      state.errors.push(validationError("BUNDLE_PATH_SYMLINK", pathFieldForPath(relativePath, indexByPath)));
      continue;
    }
    if (stats.isDirectory()) {
      await scanDirectory(bundleRoot, relativePath, indexByPath, state);
      continue;
    }
    if (!stats.isFile()) {
      state.errors.push(validationError("BUNDLE_PATH_NOT_REGULAR", pathFieldForPath(relativePath, indexByPath)));
      continue;
    }

    state.fileCount += 1;
    state.totalBytes += stats.size;
    if (state.fileCount > PUBLISH_BUNDLE_MAX_FILES) {
      state.errors.push(validationError("BUNDLE_FILE_COUNT_EXCEEDED", "$bundle"));
      state.stopped = true;
      return;
    }
    if (state.totalBytes > PUBLISH_BUNDLE_MAX_TOTAL_BYTES) {
      state.errors.push(validationError("BUNDLE_TOTAL_SIZE_EXCEEDED", "$bundle"));
      state.stopped = true;
      return;
    }
    state.files.set(relativePath, { absolutePath, sizeBytes: stats.size });
  }
}

function fieldForPath(path: string, indexByPath: Map<string, number>): string {
  const index =
    indexByPath.get(path) ??
    [...indexByPath.entries()].find(([declaredPath]) => declaredPath.startsWith(`${path}/`))?.[1];
  return index === undefined ? "$bundle" : `files[${index}]`;
}

function pathFieldForPath(path: string, indexByPath: Map<string, number>): string {
  const field = fieldForPath(path, indexByPath);
  return field === "$bundle" ? field : `${field}.path`;
}

function canonicalManifestBytes(manifest: ValidatedPublishBundleManifest): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      schema_version: manifest.schemaVersion,
      files: manifest.files.map((file) => ({
        path: file.path,
        content_type: file.contentType,
        size_bytes: file.sizeBytes,
        sha256: file.sha256,
      })),
    }),
  );
}

function digest(bytes: Uint8Array): string {
  return createHash(PUBLISH_BUNDLE_DIGEST_ALGORITHM).update(bytes).digest("hex");
}

/** The allowlisted content type for a path; the extension matches in any case (photo.JPG). */
export function publishBundleContentTypeForPath(path: string): PublishBundleContentType | undefined {
  const extension = extname(path).toLowerCase() as keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION;
  return PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION[extension];
}

/**
 * A Gallery frozen copy is the page's own dependency closure, so it accepts
 * every file type the page loads (a 3D model, an audio clip) instead of the
 * closed allowlist the docs-site bundle keeps. An allowlisted extension keeps
 * its allowlisted type, so a bundle frozen before this rule validates the same
 * way; any other type comes from Bun's MIME table, which answers
 * application/octet-stream for an extension it does not know. The static
 * route serves every file with nosniff and sandboxes document types.
 */
export function galleryBundleContentTypeForPath(path: string): string {
  return publishBundleContentTypeForPath(path) ?? mimeTypeForPath(path);
}

function isPublishBundleContentType(raw: unknown): raw is PublishBundleContentType {
  return (
    typeof raw === "string" &&
    (Object.values(PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION) as readonly string[]).includes(raw)
  );
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const prototype = Object.getPrototypeOf(raw);
  return prototype === Object.prototype || prototype === null;
}

function collectUnknownFields(
  raw: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  code: "MANIFEST_UNKNOWN_FIELD" | "MANIFEST_FILE_UNKNOWN_FIELD",
  errors: PublishBundleValidationError[],
): void {
  for (const key of Object.keys(raw).sort()) {
    if (!allowed.has(key)) {
      errors.push(validationError(code, `${prefix}${safeFieldSegment(key)}`));
    }
  }
}

function safeFieldSegment(raw: string): string {
  return /^[_a-z][_a-z0-9]{0,63}$/i.test(raw) ? raw : "$unknown";
}

function validationError(code: PublishBundleErrorCode, field: string): PublishBundleValidationError {
  return { code, field, ...ERROR_DETAILS[code] };
}

function failed(errors: PublishBundleValidationError[]): { ok: false; errors: PublishBundleValidationError[] } {
  return {
    ok: false,
    errors: errors.sort(
      (left, right) => compareStrings(left.field, right.field) || compareStrings(left.code, right.code),
    ),
  };
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
