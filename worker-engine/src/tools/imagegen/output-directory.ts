import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT_PATHS } from "../../shared/artifact-paths.ts";
import type { ImageStorageConfig } from "./image-storage.ts";

export const DEFAULT_IMAGE_OUTPUT_DIR = ARTIFACT_PATHS.IMAGES_DIR;
export const OUTPUT_DIRECTORY_DENIED_PREFIXES = [["node_modules"], ["artifacts", "deploys"]] as const;

const ANCHORED_IMAGE_WRITER_PATH = fileURLToPath(new URL("./anchored-image-write.py", import.meta.url));
const ANCHORED_IMAGE_WRITER_READY = "READY";
const ANCHORED_IMAGE_WRITER_START = "START\n";
const ANCHORED_IMAGE_WRITER_ERROR_PREFIX = "IMAGE_WRITE_ERROR:";

export interface AnchoredImageWriteOptions {
  /** Deterministic race-test seam; production callers leave this unset. */
  afterDirectoryAnchored?: () => Promise<void> | void;
}

export type InvalidImageOutputDirectoryReason =
  | "invalid_path"
  | "not_a_directory"
  | "outside_workspace"
  | "symlink_component";

export class InvalidImageOutputDirectoryError extends Error {
  readonly kind = "invalid_image_output_directory";

  constructor(
    readonly reason: InvalidImageOutputDirectoryReason,
    message: string,
  ) {
    super(message);
    this.name = "InvalidImageOutputDirectoryError";
  }
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true;
  }
  return false;
}

const DENIED_OUTPUT_DIRECTORY_NAMES = OUTPUT_DIRECTORY_DENIED_PREFIXES.map((prefix) => `\`${prefix.join("/")}\``).join(
  " or ",
);

/**
 * What an `output_dir` may be, in the words the tool listing gives the agent;
 * {@link validateImageOutputDirectory} enforces exactly this.
 */
export const IMAGE_OUTPUT_DIRECTORY_RULES = `A folder path relative to the workspace root, with \`/\` between folders and no \`\\\`, \`%\` or control characters; a trailing \`/\` is fine. Not the workspace root itself, no \`.\`, \`..\` or hidden (dot) folder, and not inside ${DENIED_OUTPUT_DIRECTORY_NAMES}.`;

/** The second half of every `invalid_path` refusal: what to send instead. */
const OUTPUT_DIRECTORY_RECOVERY =
  "Send a folder path relative to the workspace root, such as `images` or `src/assets/img`, or leave output_dir out to use the tool's default folder.";

function invalidOutputDirectoryPath(problem: string): InvalidImageOutputDirectoryError {
  return new InvalidImageOutputDirectoryError("invalid_path", `${problem}. ${OUTPUT_DIRECTORY_RECOVERY}`);
}

/**
 * Parse the agent-facing output directory as a normalized POSIX workspace path.
 * Internal spaces and Unicode are valid; surrounding whitespace and one
 * trailing `/` are dropped (the tool's own text names its defaults `images/`
 * and `videos/`). Ambiguous separators and path-control segments are rejected,
 * each with what to send instead.
 */
export function validateImageOutputDirectory(outputDir: string): string {
  const trimmedOutputDir = typeof outputDir === "string" ? outputDir.trim() : "";
  if (typeof outputDir !== "string" || trimmedOutputDir.length === 0) {
    throw invalidOutputDirectoryPath("output_dir is empty");
  }
  if (containsControlCharacter(outputDir) || outputDir.includes("%") || outputDir.includes("\\")) {
    throw invalidOutputDirectoryPath(
      "output_dir must use `/` between folders, with no `\\`, `%` or control characters",
    );
  }
  if (isAbsolute(trimmedOutputDir) || win32.isAbsolute(trimmedOutputDir) || posix.isAbsolute(trimmedOutputDir)) {
    throw invalidOutputDirectoryPath("output_dir must be relative to the workspace root, not an absolute path");
  }

  // Trimmed again after the slash, so `images /` names `images`, not a folder ending in a space.
  const normalizedOutputDir = trimmedOutputDir.endsWith("/")
    ? trimmedOutputDir.slice(0, -1).trimEnd()
    : trimmedOutputDir;
  const segments = normalizedOutputDir.split("/");
  if (normalizedOutputDir === ".") {
    throw invalidOutputDirectoryPath("output_dir cannot be the workspace root itself");
  }
  if (segments.some((segment) => segment.length === 0)) {
    throw invalidOutputDirectoryPath("output_dir has an empty folder name (a doubled `/`)");
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw invalidOutputDirectoryPath("output_dir cannot contain `.` or `..` folders");
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    throw invalidOutputDirectoryPath("output_dir cannot use a hidden folder whose name starts with `.`");
  }
  const caseFoldedSegments = segments.map((segment) => segment.toLowerCase());
  const startsWithDeniedPrefix = OUTPUT_DIRECTORY_DENIED_PREFIXES.some((prefix) =>
    prefix.every((segment, index) => caseFoldedSegments[index] === segment),
  );
  if (startsWithDeniedPrefix) {
    throw invalidOutputDirectoryPath(`output_dir cannot be inside ${DENIED_OUTPUT_DIRECTORY_NAMES}`);
  }

  return normalizedOutputDir;
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function isFileSystemError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

async function assertNoSymlinkComponents(workspaceDir: string, segments: readonly string[]): Promise<void> {
  let current = workspaceDir;
  for (const segment of segments) {
    current = join(current, segment);
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }

    if (entry.isSymbolicLink()) {
      throw new InvalidImageOutputDirectoryError(
        "symlink_component",
        "output_dir must not contain symbolic-link components",
      );
    }
    if (!entry.isDirectory()) {
      throw new InvalidImageOutputDirectoryError("not_a_directory", "output_dir components must be directories");
    }
  }
}

function assertRealPathContained(workspaceRealPath: string, outputRealPath: string): void {
  const relativePath = relative(workspaceRealPath, outputRealPath);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${posix.sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new InvalidImageOutputDirectoryError(
      "outside_workspace",
      "output_dir must resolve inside the task workspace",
    );
  }
}

async function resolveCanonicalOutputDirectory(workspaceRealPath: string, requestedPath: string): Promise<string> {
  const requestedSegments = requestedPath.split("/");
  let lexicalPath = workspaceRealPath;

  for (let index = 0; index < requestedSegments.length; index += 1) {
    lexicalPath = join(lexicalPath, requestedSegments[index] as string);
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      entry = await lstat(lexicalPath);
    } catch (error) {
      if (isMissingFileError(error)) {
        const existingParent = await realpath(resolve(workspaceRealPath, ...requestedSegments.slice(0, index)));
        const canonicalPath = resolve(existingParent, ...requestedSegments.slice(index));
        assertRealPathContained(workspaceRealPath, canonicalPath);
        return validateImageOutputDirectory(relative(workspaceRealPath, canonicalPath).split(sep).join(posix.sep));
      }
      if (isFileSystemError(error, "ENOTDIR")) {
        throw new InvalidImageOutputDirectoryError("not_a_directory", "output_dir components must be directories");
      }
      throw error;
    }

    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      throw new InvalidImageOutputDirectoryError("not_a_directory", "output_dir components must be directories");
    }
  }

  const outputRealPath = await realpath(lexicalPath);
  assertRealPathContained(workspaceRealPath, outputRealPath);
  return validateImageOutputDirectory(relative(workspaceRealPath, outputRealPath).split(sep).join(posix.sep));
}

function anchoredImageWriterCode(stderr: string): string {
  const message = stderr.trim();
  return message.startsWith(ANCHORED_IMAGE_WRITER_ERROR_PREFIX)
    ? message.slice(ANCHORED_IMAGE_WRITER_ERROR_PREFIX.length)
    : "EIO";
}

function anchoredImageWriterError(stderr: string, filename: string): NodeJS.ErrnoException {
  const code = anchoredImageWriterCode(stderr);
  const error = new Error(`Anchored image write failed with ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  error.path = filename;
  error.syscall = "openat";
  return error;
}

function anchoredImageWriterEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    PYTHONUTF8: "1",
  };
}

async function prepareAnchoredImageOutputDirectory(workspaceRoot: string, outputDir: string): Promise<void> {
  const process = Bun.spawn(["python3", ANCHORED_IMAGE_WRITER_PATH, "prepare", workspaceRoot, outputDir], {
    env: anchoredImageWriterEnv(),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  if (exitCode === 0) return;

  const code = anchoredImageWriterCode(stderr);
  if (code === "ENOTDIR") {
    throw new InvalidImageOutputDirectoryError("not_a_directory", "output_dir components must be directories");
  }
  if (code === "ELOOP" || code === "ENOENT" || code === "EEXIST") {
    throw new InvalidImageOutputDirectoryError(
      "symlink_component",
      "output_dir changed while its directory anchor was being prepared",
    );
  }
  throw new Error(`Anchored image output preparation failed with ${code}`);
}

async function readAnchoredImageWriterReady(stdout: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let message = "";
  try {
    while (!message.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      message += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    return message.trim();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Walk and create output components relative to a trusted workspace descriptor,
 * then write relative to the retained final directory descriptor. Bun/Node
 * expose no openat(2), and macOS cannot resolve child paths through /dev/fd.
 * Python is an existing checked worker capability and supplies the same
 * macOS/Linux dir_fd contract without an experimental FFI dependency.
 */
export async function writeImageThroughAnchoredDirectory(
  workspaceRoot: string,
  outputDir: string,
  filename: string,
  buffer: Buffer,
  options: AnchoredImageWriteOptions,
): Promise<void> {
  const process = Bun.spawn(["python3", ANCHORED_IMAGE_WRITER_PATH, "write", workspaceRoot, outputDir, filename], {
    env: anchoredImageWriterEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderrPromise = new Response(process.stderr).text();
  const readyMessage = await readAnchoredImageWriterReady(process.stdout);

  if (readyMessage !== ANCHORED_IMAGE_WRITER_READY) {
    process.stdin.end();
    const [exitCode, stderr] = await Promise.all([process.exited, stderrPromise]);
    if (exitCode === 0) throw new Error("Anchored image writer exited before acquiring the output directory");
    throw anchoredImageWriterError(stderr, filename);
  }

  try {
    await options.afterDirectoryAnchored?.();
  } catch (error) {
    process.kill();
    process.stdin.end();
    await Promise.all([process.exited, stderrPromise]);
    throw error;
  }

  try {
    process.stdin.write(ANCHORED_IMAGE_WRITER_START);
    process.stdin.write(buffer);
    await process.stdin.flush();
    process.stdin.end();
  } catch (error) {
    process.stdin.end();
    const [exitCode, stderr] = await Promise.all([process.exited, stderrPromise]);
    if (exitCode !== 0) throw anchoredImageWriterError(stderr, filename);
    throw error;
  }
  const [exitCode, stderr] = await Promise.all([process.exited, stderrPromise]);
  if (exitCode !== 0) throw anchoredImageWriterError(stderr, filename);
}

/**
 * Create and verify the image output directory before any generated bytes are
 * written. Allowed in-workspace symlinks are canonicalized to the real
 * workspace-relative directory used by storage and result URLs. The canonical
 * path is then prepared descriptor-relative for race-safe image writes.
 */
export async function prepareImageOutputStorage(
  requestedOutputDir: string | undefined,
  workspaceCwd: string,
  defaultOutputDir: string = DEFAULT_IMAGE_OUTPUT_DIR,
): Promise<ImageStorageConfig> {
  const requestedPath = validateImageOutputDirectory(
    requestedOutputDir === undefined || requestedOutputDir.trim().length === 0 ? defaultOutputDir : requestedOutputDir,
  );
  const workspaceRealPath = await realpath(resolve(workspaceCwd));
  const lexicalStorageDir = resolve(workspaceRealPath, ...requestedPath.split("/"));
  assertRealPathContained(workspaceRealPath, lexicalStorageDir);
  const outputDir = await resolveCanonicalOutputDirectory(workspaceRealPath, requestedPath);
  const canonicalSegments = outputDir.split("/");

  await assertNoSymlinkComponents(workspaceRealPath, canonicalSegments);
  await prepareAnchoredImageOutputDirectory(workspaceRealPath, outputDir);
  await assertNoSymlinkComponents(workspaceRealPath, canonicalSegments);

  const preparedRealPath = await realpath(resolve(workspaceRealPath, ...canonicalSegments));
  assertRealPathContained(workspaceRealPath, preparedRealPath);

  return { storageDir: preparedRealPath, baseUrl: outputDir, workspaceRoot: workspaceRealPath };
}

/**
 * Re-check a prepared config immediately before saving bytes. The write helper
 * independently walks this validated path from the workspace descriptor.
 */
export async function verifyPreparedImageOutputStorage(config: ImageStorageConfig): Promise<string | undefined> {
  if (!config.workspaceRoot) return undefined;

  const outputDir = validateImageOutputDirectory(config.baseUrl);
  const workspaceRealPath = await realpath(config.workspaceRoot);
  const expectedStorageDir = resolve(workspaceRealPath, ...outputDir.split("/"));
  if (resolve(config.storageDir) !== expectedStorageDir) {
    throw new InvalidImageOutputDirectoryError(
      "outside_workspace",
      "image storage directory does not match its workspace-relative output_dir",
    );
  }

  await assertNoSymlinkComponents(workspaceRealPath, outputDir.split("/"));
  const outputRealPath = await realpath(config.storageDir);
  assertRealPathContained(workspaceRealPath, outputRealPath);
  return workspaceRealPath;
}

export function invalidImageOutputDirectoryToolPayload(error: InvalidImageOutputDirectoryError): {
  error: string;
  error_kind: "invalid_image_output_directory";
  reason: InvalidImageOutputDirectoryReason;
} {
  return {
    error: error.message,
    error_kind: error.kind,
    reason: error.reason,
  };
}
