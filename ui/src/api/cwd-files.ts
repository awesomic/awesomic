/**
 * v2 cwd files API — read/list/write the agent's task workspace.
 *
 * Maps to:
 *   GET    /agent/sessions/:id/files                    → { tree: WorkspaceFile[] }
 *   GET    /agent/sessions/:id/files/<rel>              → binary file body
 *   PUT    /agent/sessions/:id/files/<rel>              → durable or workspace-only write result
 */

import * as v from "valibot";
import { type PreviewMissReason, parsePreviewMissReason } from "../lib/preview-miss-reason";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { snakeToCamel } from "./case";
import { ApiError, request } from "./client";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

export const WorkspaceFileSchema = v.object({
  path: v.string(),
  size: v.number(),
  mimeType: v.string(),
  mtimeMs: v.number(),
});
export type WorkspaceFile = v.InferOutput<typeof WorkspaceFileSchema>;

export const WorkspaceTreeResponseSchema = v.object({
  tree: v.array(WorkspaceFileSchema),
});
export type WorkspaceTreeResponse = v.InferOutput<typeof WorkspaceTreeResponseSchema>;

const DurableUuidSchema = v.pipe(v.string(), v.uuid());
const WRITE_FILE_PERSISTENCE = {
  durable: "durable",
  workspaceOnly: "workspace_only",
} as const;

const WriteFileResponseBaseSchema = {
  ok: v.literal(true),
  path: v.string(),
  size: v.number(),
  mtimeMs: v.number(),
};

const DurableWriteFileResponseSchema = v.strictObject({
  ...WriteFileResponseBaseSchema,
  persistence: v.literal(WRITE_FILE_PERSISTENCE.durable),
  durableFileId: DurableUuidSchema,
  durableVersionId: DurableUuidSchema,
  durableVersionNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const WorkspaceOnlyWriteFileResponseSchema = v.strictObject({
  ...WriteFileResponseBaseSchema,
  persistence: v.literal(WRITE_FILE_PERSISTENCE.workspaceOnly),
});

export const WriteFileResponseSchema = v.variant("persistence", [
  DurableWriteFileResponseSchema,
  WorkspaceOnlyWriteFileResponseSchema,
]);
export type WriteFileResponse = v.InferOutput<typeof WriteFileResponseSchema>;

/** The write landed in the workspace only; no new Files version was made (Files may keep a newer one). */
export function isWorkspaceOnlyWrite(response: WriteFileResponse): boolean {
  return response.persistence === WRITE_FILE_PERSISTENCE.workspaceOnly;
}

export const SESSION_FILE_EDIT_IN_PROGRESS_CODE = "SESSION_FILE_EDIT_IN_PROGRESS";
export const SESSION_FILE_SYNC_FAILED_CODE = "SESSION_FILE_SYNC_FAILED";
export const SESSION_FILE_PARTIAL_COMMIT_CODE = "SESSION_FILE_PARTIAL_COMMIT";
/** A conditional write found the file changed since the caller read it (412). */
export const SESSION_FILE_CHANGED_CODE = "SESSION_FILE_CHANGED";

export class CwdFileRequestError extends ApiError {
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super({ status, body: { message } });
    this.name = "CwdFileRequestError";
    this.code = code;
  }
}

/** The file changed between the caller's read and its conditional write: read again, then retry. */
export function isCwdFileChangedConflict(error: unknown): error is CwdFileRequestError {
  return error instanceof CwdFileRequestError && error.status === 412 && error.code === SESSION_FILE_CHANGED_CODE;
}

export function isCwdFileAuthorizationFailure(error: unknown): error is CwdFileRequestError {
  return error instanceof CwdFileRequestError && (error.status === 401 || error.status === 403);
}

/**
 * A 403 is an access decision, not an expired session: the caller must not
 * offer a retry, because a fresh probe would be denied the same way.
 */
export function isCwdFileAccessDenied(error: unknown): error is CwdFileRequestError {
  return error instanceof CwdFileRequestError && error.status === 403;
}

/** The file is gone: deleted or moved since the caller opened it. */
export function isCwdFileMissing(error: unknown): error is CwdFileRequestError {
  return error instanceof CwdFileRequestError && error.status === 404;
}

/** An agent turn is writing this workspace: the write is refused until it ends. */
export function isCwdFileEditInProgress(error: unknown): error is CwdFileRequestError {
  return (
    error instanceof CwdFileRequestError && error.status === 409 && error.code === SESSION_FILE_EDIT_IN_PROGRESS_CODE
  );
}

export const FileShareVisibilitySchema = v.picklist(["private", "team", "public"]);
export type FileShareVisibility = v.InferOutput<typeof FileShareVisibilitySchema>;

export const FileShareResponseSchema = v.object({
  path: v.string(),
  visibility: FileShareVisibilitySchema,
});
export type FileShareResponse = v.InferOutput<typeof FileShareResponseSchema>;

/** GET /agent/sessions/:id/files — workspace tree (relative paths, sorted). */
export async function listFiles(sessionId: string): Promise<WorkspaceFile[]> {
  const res = await request<WorkspaceTreeResponse>(`/agent/sessions/${encodeURIComponent(sessionId)}/files`);
  const parsed = v.safeParse(WorkspaceTreeResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`listFiles: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output.tree;
}

/**
 * GET /agent/sessions/:id/files/<rel> — read one file.
 *
 * `request()` is JSON-only by default; for binary file bodies we use
 * `fetch` directly with the same access-token cookie / Bearer the SDK
 * client uses. This is the only API module that opts out of `request()`.
 *
 * pattern-skip: binary stream — request() returns parsed JSON, we need ArrayBuffer
 */
export async function readFile(
  sessionId: string,
  relPath: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ blob: Blob; mimeType: string }> {
  const url = buildFileUrl(sessionId, relPath);
  const res = await fetch(url, {
    credentials: "include",
    headers: authHeaders(),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    throw await cwdFileRequestError("readFile", res);
  }
  const mimeType = res.headers.get("Content-Type") ?? "application/octet-stream";
  const blob = await res.blob();
  return { blob, mimeType };
}

/**
 * The outcome of one authorized single-byte probe.
 *
 * A miss carries the server's reason when it sent one. `reason: null` means the
 * 404 named no state — an older worker, or a 404 raised before the read route's
 * durable fallback ran — and the caller shows the generic sentence.
 */
export type FileProbeResult = { exists: true } | { exists: false; reason: PreviewMissReason | null };

/**
 * Verify one workspace file through the same collaborator-aware read route the
 * preview uses, while transferring at most one byte.
 *
 * Returns the miss reason rather than a bare boolean: the route distinguishes
 * five miss states and the UI has to tell them apart to say anything true.
 */
export async function probeFileExists(
  sessionId: string,
  relPath: string,
  options: { signal?: AbortSignal } = {},
): Promise<FileProbeResult> {
  const headers = new Headers(authHeaders());
  headers.set("Range", "bytes=0-0");
  const res = await fetch(buildFileUrl(sessionId, relPath), {
    credentials: "include",
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 404) return { exists: false, reason: await readMissReason(res) };
  if (res.status === 416 && res.headers.get("Content-Range") === "bytes */0") return { exists: true };
  if (!res.ok) throw await cwdFileRequestError("probeFileExists", res);
  return { exists: true };
}

/**
 * Read the miss reason out of a 404 body.
 *
 * Parsed once, here, at the process boundary that owns this response — never at
 * a consumer. A malformed or truncated body is an ordinary unnamed miss, not an
 * error worth surfacing over the miss itself.
 */
async function readMissReason(response: Response): Promise<PreviewMissReason | null> {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    return parsePreviewMissReason((JSON.parse(text) as { reason?: unknown }).reason);
  } catch {
    return null;
  }
}

/**
 * Workspace file URLs never carry the session token. They end up in `href`,
 * `src`, "open in new tab" and "copy link", and a generated HTML file opened
 * from one can read its own `location.search` — a token there is an account
 * takeover. Browser-native requests (`<img>`, `<video>`, downloads, top-level
 * navigation) authenticate with the httpOnly session cookie instead; fetch
 * callers also send the `Authorization` header.
 */
export function buildFileUrl(sessionId: string, relPath: string): string {
  return new URL(
    apiUrl(`/agent/sessions/${encodeURIComponent(sessionId)}/files/${encodePath(relPath)}`),
    browserOrigin(),
  ).toString();
}

export function buildFileDownloadUrl(sessionId: string, relPath: string): string {
  return new URL(
    apiUrl(`/agent/sessions/${encodeURIComponent(sessionId)}/files/${encodePath(relPath)}/download`),
    browserOrigin(),
  ).toString();
}

/**
 * PUT /agent/sessions/:id/files/<rel> — write one file. Body is the raw
 * bytes (Blob / string / ArrayBuffer). Backend creates intermediate dirs.
 *
 * `ifMatch` (the sha256 hex of the bytes the caller read) makes the write
 * conditional: when the file changed since, the server refuses it and this
 * throws an error `isCwdFileChangedConflict` recognizes, instead of
 * overwriting someone else's save.
 *
 * pattern-skip: raw body (string/Blob) — request() expects JSON body
 */
export async function writeFile(
  sessionId: string,
  relPath: string,
  content: string | Blob | ArrayBuffer,
  options: { ifMatch?: string } = {},
): Promise<WriteFileResponse> {
  const url = apiUrl(`/agent/sessions/${encodeURIComponent(sessionId)}/files/${encodePath(relPath)}`);
  const headers = new Headers(authHeaders());
  if (options.ifMatch !== undefined) headers.set("If-Match", `"${options.ifMatch}"`);
  const res = await fetch(url, {
    method: "PUT",
    credentials: "include",
    headers,
    body: content,
  });
  if (!res.ok) {
    throw await cwdFileRequestError("writeFile", res);
  }
  // request() does snake→camel for JSON paths; we opt out (binary body),
  // so we re-apply the conversion manually before schema validation.
  const json = snakeToCamel<unknown>(await res.json());
  const parsed = v.safeParse(WriteFileResponseSchema, json);
  if (!parsed.success) {
    throw new Error(`writeFile: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

/** GET /agent/sessions/:id/file-shares/<rel> — read current visibility. */
export async function getFileShare(sessionId: string, relPath: string): Promise<FileShareResponse> {
  const res = await request<FileShareResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/file-shares/${encodePath(relPath)}`,
  );
  const parsed = v.safeParse(FileShareResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`getFileShare: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

/** PATCH /agent/sessions/:id/file-shares/<rel> — set private/team/public visibility. */
export async function updateFileShare(
  sessionId: string,
  relPath: string,
  visibility: FileShareVisibility,
): Promise<FileShareResponse> {
  const res = await request<FileShareResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/file-shares/${encodePath(relPath)}`,
    {
      method: "PATCH",
      body: { visibility },
    },
  );
  const parsed = v.safeParse(FileShareResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`updateFileShare: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

/** URL-encode every path segment while keeping the `/` separators intact. */
function encodePath(relPath: string): string {
  return relPath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map(encodeURIComponent)
    .join("/");
}

function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

function browserOrigin(): string {
  try {
    const origin = typeof window !== "undefined" ? window.location?.origin : globalThis.location?.origin;
    return origin && origin !== "null" ? origin : "http://localhost";
  } catch {
    return "http://localhost";
  }
}

function authHeaders(): HeadersInit {
  const token = authToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function authToken(): string | null {
  try {
    const storage = globalThis.localStorage ?? (typeof window === "undefined" ? undefined : window.localStorage);
    return storage?.getItem(STORAGE_KEYS.authToken) ?? null;
  } catch {
    return null;
  }
}

async function cwdFileRequestError(operation: string, response: Response): Promise<CwdFileRequestError> {
  const text = await response.text().catch(() => "");
  let code: string | null = null;
  let detail = text;
  if (text) {
    try {
      const payload = JSON.parse(text) as { code?: unknown; error?: unknown; message?: unknown };
      code = typeof payload.code === "string" ? payload.code : null;
      if (typeof payload.message === "string") detail = payload.message;
      else if (typeof payload.error === "string") detail = payload.error;
    } catch {
      // Plain-text error bodies stay useful in the message.
    }
  }
  const suffix = detail ? ` ${detail}` : "";
  return new CwdFileRequestError(
    `${operation} failed: ${response.status} ${response.statusText}${suffix}`.trim(),
    response.status,
    code,
  );
}
