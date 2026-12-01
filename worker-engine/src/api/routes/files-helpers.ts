import { join, normalize, relative, resolve } from "node:path";
import {
  CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/agent/chat-attachment-contract.ts";
import { MAX_SVG_BYTES, SVG_MIME, sanitizeSvg } from "@/lib/svg-sanitize.ts";
import { ValidationError } from "@/shared/errors.ts";
import { FILE_LIST_DEFAULT_LIMIT, FILE_LIST_MAX_LIMIT } from "@/shared/file-list-limits.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";

export const PENDING_TTL_MS = 2 * 60 * 60 * 1000; // 2h — matches orphan-sweep cron
export const MAX_FILE_NAME_LENGTH = 240;
export const CHECKSUM_SHA256_RE = /^[a-f0-9]{64}$/;

const UNSAFE_INLINE_MIME_TYPES = new Set([
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/ecmascript",
  "text/ecmascript",
]);

// Inline-unsafe types we nonetheless ACCEPT on upload because they are
// reject-validated at ingest (see lib/svg-sanitize.ts) and only ever served
// as a download / `application/octet-stream`
const UPLOAD_ALLOWED_UNSAFE_INLINE_MIME_TYPES = new Set(["image/svg+xml"]);

// `application/octet-stream` is NOT on this list (would neutralise the allowlist).
// `text/html`, `text/javascript`, `text/css` are explicitly excluded — even with
// `X-Content-Type-Options: nosniff` they can be rendered as HTML in some browser
// contexts, enabling stored XSS. Downloads/stream paths also set nosniff.
const ALLOWED_MIME_PREFIXES = ["image/", "video/", "audio/", "font/"] as const;

// Figma design files (`.fig`) have no registered IANA MIME. Clients declare
// this synthetic type on upload; the raw `.fig` is stored but never seeded
// into a workspace — a background parser extracts a navigable index + assets
// as separate project_files (§63).
export const FIGMA_MIME = "application/x-figma";

const ALLOWED_MIME_EXACT = new Set([
  "application/pdf",
  "application/zip",
  "application/json",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/x-markdown",
  FIGMA_MIME,
]);

export interface FileRow {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  kind: string;
  name: string;
  mime_type: string | null;
  size_bytes: number | null;
  storage_backend: string;
  storage_path: string | null;
  external_url: string | null;
  purpose: string | null;
  agent_context: string | null;
  labels: unknown;
  metadata: unknown;
  source_run_id: string | null;
  source_task_id: string | null;
  source_task_title: string | null;
  source_task_brief: string | null;
  source_task_created_by_name: string | null;
  source_task_created_by_email: string | null;
  site_id: string | null;
  site_name: string | null;
  site_slug: string | null;
  site_status: string | null;
  site_primary_domain: string | null;
  site_published_url: string | null;
  current_version_id: string | null;
  upload_status: string;
  upload_idempotency_key: string | null;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  uploaded_by_email: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** The DM this file was attached in; such a file is readable by that DM's members only. */
  private_chat_id?: string | null;
}

/**
 * The user message a staged chat attachment is reserved for, once its bytes are
 * fully assembled. Shared-workspace chat attachments stay `pending` until the
 * worker projects them at turn start; any other pending file returns null.
 */
export function stagedChatAttachmentBinding(
  file: Pick<FileRow, "upload_status" | "purpose" | "metadata" | "storage_path" | "size_bytes">,
): { sessionId: string; messageId: string } | null {
  if (file.upload_status !== "pending" || file.purpose !== CHAT_ATTACHMENT_UPLOAD_PURPOSE) return null;
  if (!file.storage_path || file.size_bytes == null) return null;
  const metadata = file.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  if (record[CHAT_ATTACHMENT_READY_METADATA_KEY] !== true) return null;
  const sessionId = record[CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY];
  const messageId = record[CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY];
  if (typeof sessionId !== "string" || !sessionId || typeof messageId !== "string" || !messageId) return null;
  return { sessionId, messageId };
}

export function normalizeMimeType(mime: string | null): string {
  return mime?.split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * The single MIME essence a browser will use for this header value, or `null`
 * when it is not ONE well-formed type. Fetch's "extract a MIME type" splits on
 * commas and keeps the LAST valid type, so `image/png;x=,text/html` renders as
 * HTML even though `normalizeMimeType` (which cuts at `;`) reads `image/png`.
 * Any comma therefore disqualifies the value instead of being parsed around.
 */
export function singleMimeEssence(mime: string | null | undefined): string | null {
  if (!mime || mime.includes(",")) return null;
  const essence = normalizeMimeType(mime);
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(essence) ? essence : null;
}

/**
 * Adobe Illustrator `.ai`. Since Illustrator CS a `.ai` saved with "Create PDF
 * Compatible File" (the default) is a PDF inside, so it is stored and served as
 * `application/pdf` under its `.ai` name and the agent reads it like any PDF.
 * The browser reports `application/postscript` (or nothing) for it; that type
 * stays refused in general because PostScript is a program. Assembly checks the
 * bytes really are a PDF (`requireIllustratorPdf`).
 */
export const ILLUSTRATOR_NOT_PDF_COMPATIBLE = "illustrator_not_pdf_compatible";
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46] as const; // "%PDF"

export function isIllustratorFileName(name: string): boolean {
  return /\.ai$/i.test(name);
}

/** The MIME an upload is stored under: an Illustrator file is a PDF whatever the client declared. */
export function uploadMimeForName(name: string, declaredMime: string): string {
  return isIllustratorFileName(name) ? "application/pdf" : declaredMime;
}

/**
 * Ingest guard for an Illustrator upload: reads just enough of the stream to
 * see its first four bytes and throws `illustrator_not_pdf_compatible` unless
 * they are `%PDF`. Old PostScript-only `.ai` files, and anything else renamed to
 * `.ai`, never reach storage. On success it returns a stream that replays the
 * peeked bytes and then the rest, unbuffered.
 *
 * The check runs before the bytes are handed to storage, not as a transform
 * inside the pipe: a web stream that errors mid-pipe leaves the local disk
 * driver's `Readable.fromWeb` pipeline waiting forever under Bun.
 */
export async function requireIllustratorPdf(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const peeked: Uint8Array[] = [];
  let checked = 0;
  let mismatch = false;
  while (checked < PDF_MAGIC.length && !mismatch) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    peeked.push(value);
    for (let i = 0; checked < PDF_MAGIC.length && i < value.byteLength && !mismatch; i += 1, checked += 1) {
      mismatch = value[i] !== PDF_MAGIC[checked];
    }
  }
  if (mismatch || checked < PDF_MAGIC.length) {
    await reader.cancel().catch(() => undefined);
    throw new ValidationError(ILLUSTRATOR_NOT_PDF_COMPATIBLE);
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const head = peeked.shift();
      if (head) return controller.enqueue(head);
      const { done, value } = await reader.read();
      if (done) controller.close();
      else if (value) controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function isAllowedMime(mime: string): boolean {
  const normalized = singleMimeEssence(mime);
  if (normalized === null) return false;
  // Carve-out: sanitised-at-ingest types are uploadable but stay inline-unsafe.
  if (UPLOAD_ALLOWED_UNSAFE_INLINE_MIME_TYPES.has(normalized)) return true;
  if (UNSAFE_INLINE_MIME_TYPES.has(normalized)) return false;
  if (ALLOWED_MIME_EXACT.has(normalized)) return true;
  return ALLOWED_MIME_PREFIXES.some((p) => normalized.startsWith(p));
}

/**
 * The Content-Type a project file is served INLINE with. The security boundary
 * is not this function: every project-file response also carries the
 * fail-closed sandbox CSP (`sandbox-csp.ts`), so an unknown type that renders as
 * a document still runs in an opaque origin. That is why this stays a
 * reject-list — the HTML preview pipeline reads the stream Content-Type of each
 * referenced asset (CSS, fonts, images, media), and narrowing it would break
 * previews. It only keeps the known active document types from rendering at
 * all, and turns anything that is not ONE well-formed type into a download.
 */
export function safeInlineContentType(mime: string | null): string {
  const essence = singleMimeEssence(mime);
  if (essence === null || UNSAFE_INLINE_MIME_TYPES.has(essence)) return "application/octet-stream";
  return mime ?? "application/octet-stream";
}

/**
 * Ingest guard for SVG uploads. For `image/svg+xml` it buffers the stream (up
 * to MAX_SVG_BYTES), reject-validates it (lib/svg-sanitize), and returns the
 * safe bytes to store. Returns `null` for every other MIME so the caller
 * streams the original body straight through, unbuffered.
 *
 * Throws ValidationError when a file *declared* as SVG isn't a safe SVG — this
 * is where "users can't hijack the SVG or smuggle non-SVG content" is enforced
 * server-side (the declared MIME is otherwise client-controlled).
 */
export async function prepareSvgUploadBytes(
  mime: string | null,
  body: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (normalizeMimeType(mime) !== SVG_MIME) return null;

  // Capped read: never buffer more than the SVG size limit, even if the client
  // streams past its declared size_bytes.
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_SVG_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ValidationError("invalid_svg: file exceeds the SVG size limit");
    }
    chunks.push(value);
  }
  const raw = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const result = sanitizeSvg(new TextDecoder().decode(raw));
  if (!result.ok) throw new ValidationError(`invalid_svg: ${result.error}`);
  return new TextEncoder().encode(result.svg);
}

export function resolveLegacyGeneratedArtifactPath(
  file: { kind: string; storage_path: string | null },
  artifactsRoot = resolve(process.cwd(), "artifacts"),
): string | null {
  if (file.kind !== "generated_artifact" || !file.storage_path) return null;
  if (file.storage_path.startsWith("teams/") || file.storage_path.startsWith("projects/")) return null;

  const normalized = normalize(file.storage_path);
  if (normalized.startsWith("..") || normalized.startsWith("/")) return null;

  const root = resolve(artifactsRoot);
  const abs = resolve(join(root, normalized));
  const rel = relative(root, abs);
  if (rel.startsWith("..") || rel.startsWith("/")) return null;
  return abs;
}

/**
 * The list cursor's timestamp, rendered by Postgres at full microsecond
 * precision. A JS `Date` keeps only milliseconds, so a cursor built from one
 * lands before the rows of a batch that share the boundary row's timestamp.
 */
export const FILE_LIST_CURSOR_AT_SELECT = `to_char(pf.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** `limit` query value → page size; null when it is not a whole number in range. */
export function parseFileListLimit(raw: string | null): number | null {
  if (raw === null) return FILE_LIST_DEFAULT_LIMIT;
  if (!/^[1-9][0-9]{0,3}$/.test(raw)) return null;
  const limit = Number(raw);
  return limit <= FILE_LIST_MAX_LIMIT ? limit : null;
}

/** The name itself, then `name (1).ext` … `name (999).ext`, each fitting `MAX_FILE_NAME_LENGTH`. */
export function* fileNameCandidates(requestedName: string): Generator<string> {
  yield requestedName;
  const dot = requestedName.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < requestedName.length - 1;
  const stem = hasExtension ? requestedName.slice(0, dot) : requestedName;
  const ext = hasExtension ? requestedName.slice(dot) : "";

  for (let i = 1; i <= 999; i += 1) {
    const suffix = ` (${i})`;
    const maxStemLength = Math.max(1, MAX_FILE_NAME_LENGTH - suffix.length - ext.length);
    yield `${stem.slice(0, maxStemLength)}${suffix}${ext}`;
  }
}

export function chooseAvailableFileName(requestedName: string, existingNames: Iterable<string>): string {
  const seen = new Set(Array.from(existingNames, (name) => name.toLowerCase()));
  for (const candidate of fileNameCandidates(requestedName)) {
    if (!seen.has(candidate.toLowerCase())) return candidate;
  }
  throw new ValidationError("too many files with the same name");
}

// Process-local only: DB row locks keep correctness across workers; this just
// avoids overlapping storage writes inside one API process.
const fileUploadLocks = new Map<string, Promise<unknown>>();

export async function withFileUploadLock<T>(fileId: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileUploadLocks.get(fileId) ?? Promise.resolve();
  const settled = prev.then(fn, fn);
  fileUploadLocks.set(fileId, settled);
  try {
    return await settled;
  } finally {
    if (fileUploadLocks.get(fileId) === settled) {
      fileUploadLocks.delete(fileId);
    }
  }
}

export function validateUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[a-f0-9-]{36}$/.test(raw)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return raw;
}

export function validateOptionalUuid(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  return validateUuid(raw, field);
}

export function validateName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("name must be non-empty");
  if (trimmed.length > MAX_FILE_NAME_LENGTH) throw new ValidationError("name must be ≤240 characters");
  // Strip any path separators + control chars from the display name —
  // storage key is UUIDs only but the name is shown to the user.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — we want to strip control chars from user input
  const name = trimmed.replace(/[\u0000-\u001f/\\]/g, "");
  // What is left must still be one project path segment (`isSafePathSegment`): not empty, `.` or `..`.
  if (!isSafePathSegment(name)) throw new ValidationError("name must not be ., .. or only separators");
  return name;
}
