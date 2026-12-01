import { ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactUrlSecrets } from "./middleware/error-handler.ts";

const log = createLogger("read-json-body");

export interface ReadJsonBodyOptions {
  maxBytes?: number;
}

export function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

/** The 404 every route wrapper returns when a path parameter fails to extract. */
export function notFoundResponse(): Response {
  return jsonResponse({ error: "Not Found", code: "NOT_FOUND" }, 404);
}

/**
 * Extract a path parameter from a URL pathname.
 * Pattern: /runs/:id -> extracts id segment; with a suffix, /runs/:id/events.
 * Rejects ids containing "/", so it never matches a deeper path by accident.
 */
export function matchRunId(pathname: string, prefix: string, suffix?: string): string | null {
  if (suffix) {
    if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return null;
    const id = pathname.slice(prefix.length, pathname.length - suffix.length);
    if (!id || id.includes("/")) return null;
    return id;
  }

  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  return rest;
}

async function sha256Hex(s: string): Promise<string> {
  const data = new TextEncoder().encode(s);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** `application/json` or a structured `+json` media type, parameters ignored. */
function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || (mediaType.startsWith("application/") && mediaType.endsWith("+json"));
}

function unsupportedMediaType(): WorkerError {
  return new WorkerError("Request body must be sent as application/json", "UNSUPPORTED_MEDIA_TYPE", 415);
}

function bodyTooLarge(maxBytes: number): WorkerError {
  return new WorkerError(`Request body exceeds ${maxBytes} bytes`, "PAYLOAD_TOO_LARGE", 413);
}

async function readBodyBytes(req: Request, maxBytes?: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let actualBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    actualBytes += value.byteLength;
    if (maxBytes !== undefined && actualBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw bodyTooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(actualBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readBodyText(req: Request, maxBytes?: number): Promise<{ raw: string; actualBytes: number }> {
  const bytes = await readBodyBytes(req, maxBytes);
  return { raw: new TextDecoder().decode(bytes), actualBytes: bytes.byteLength };
}

/**
 * The raw body of an unauthenticated route with a small trust boundary: a
 * declared Content-Length over `maxBytes` is refused before reading, and a
 * streamed body is cancelled as soon as it crosses the cap. Throws the 413
 * `PAYLOAD_TOO_LARGE` WorkerError either way.
 */
export async function readCappedBodyText(req: Request, maxBytes: number): Promise<string> {
  const declared = Number.parseInt(req.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await req.body?.cancel().catch(() => {});
    throw bodyTooLarge(maxBytes);
  }
  return (await readBodyText(req, maxBytes)).raw;
}

/**
 * The raw bytes of a body with a route-specific cap, under the same rule as `readCappedBodyText`:
 * a declared Content-Length over `maxBytes` is refused before reading, and a streamed body is
 * cancelled as soon as it crosses the cap (413 `PAYLOAD_TOO_LARGE`). For a multipart route, which
 * must not hand an uncapped body to `Request.formData()`.
 */
export async function readCappedBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number.parseInt(req.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await req.body?.cancel().catch(() => {});
    throw bodyTooLarge(maxBytes);
  }
  return readBodyBytes(req, maxBytes);
}

function bodyFingerprintLogFields(
  include: boolean,
  fields: Record<string, string | null>,
): Record<string, string | null> {
  return include ? fields : {};
}

/**
 * Read a JSON object from a request, refusing to parse it when the wire body
 * does not match the declared Content-Length. Silent body corruption between
 * client and Bun (proxy redaction, HTTP/2 stream resets, transform rules) was
 * producing user records like email="autologin@example.com" from a payload
 * that contained "autologin1778097490@example.com" — JSON happened to stay
 * syntactically valid after substrings vanished, so handlers wrote truncated
 * fields to the database. Verifying the byte count at the boundary turns
 * silent data corruption into a 400 plus a forensic log line (cf-ray, body
 * sha-256) we can grep for later.
 *
 * Callers with a smaller route-specific trust boundary may pass `maxBytes`.
 * Declared oversize bodies are rejected before reading; streamed bodies are
 * cancelled as soon as the observed byte count crosses the cap.
 */
async function readJsonBodyWithPolicy<T>(
  req: Request,
  includeBodyFingerprints: boolean,
  options: ReadJsonBodyOptions = {},
): Promise<T> {
  const declared = req.headers.get("content-length");
  const declaredNum = declared === null ? null : Number.parseInt(declared, 10);
  if (
    options.maxBytes !== undefined &&
    declaredNum !== null &&
    Number.isFinite(declaredNum) &&
    declaredNum > options.maxBytes
  ) {
    throw bodyTooLarge(options.maxBytes);
  }

  const { raw, actualBytes } = await readBodyText(req, options.maxBytes);
  if (declared !== null) {
    if (declaredNum !== null && Number.isFinite(declaredNum) && declaredNum !== actualBytes) {
      log.error("Request body length mismatch — likely upstream truncation", {
        declared: declaredNum,
        actual: actualBytes,
        cf_ray: req.headers.get("cf-ray"),
        forwarded_for: req.headers.get("x-forwarded-for"),
        method: req.method,
        url: redactUrlSecrets(req.url),
        ...bodyFingerprintLogFields(includeBodyFingerprints, {
          body_sha256: await sha256Hex(raw).catch(() => "?"),
        }),
      });
      throw new ValidationError("Request body did not match declared Content-Length");
    }
  }

  // X-Awesomic-Body-SHA256: end-to-end integrity. The UI client sends a
  // hex SHA-256 of the wire bytes; we recompute and compare. Catches any
  // intermediary that mutated the body, including modifications that
  // updated Content-Length to match (which the length check above can't
  // see). External callers (curl, scripts) won't send the header — they
  // fall through and rely on the length check alone.
  const declaredHash = req.headers.get("x-awesomic-body-sha256");
  if (declaredHash) {
    const actualHash = await sha256Hex(raw).catch(() => null);
    if (actualHash && actualHash.toLowerCase() !== declaredHash.toLowerCase()) {
      log.error("Request body sha-256 mismatch — body was mutated in transit", {
        ...bodyFingerprintLogFields(includeBodyFingerprints, {
          declared_hash: declaredHash,
          actual_hash: actualHash,
        }),
        body_bytes: actualBytes,
        cf_ray: req.headers.get("cf-ray"),
        forwarded_for: req.headers.get("x-forwarded-for"),
        method: req.method,
        url: redactUrlSecrets(req.url),
      });
      throw new ValidationError("Request body integrity check failed");
    }
  }

  // A non-empty JSON body must be declared as JSON. A browser can send
  // `text/plain` (or an untyped Blob) cross-origin without a CORS preflight, so
  // accepting it would let a foreign page reach a JSON endpoint as a "simple"
  // request. An empty body declares nothing and keeps its existing meaning.
  if (raw.length > 0 && !isJsonContentType(req.headers.get("content-type"))) {
    throw unsupportedMediaType();
  }

  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? null : JSON.parse(raw);
  } catch {
    throw new ValidationError("Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return parsed as T;
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: Request,
  options: ReadJsonBodyOptions = {},
): Promise<T> {
  return readJsonBodyWithPolicy<T>(req, true, options);
}

/**
 * JSON integrity parsing for credential-bearing routes. It preserves the same
 * corruption checks while omitting body-derived hashes from logs.
 */
export async function readSensitiveJsonBody<T = Record<string, unknown>>(
  req: Request,
  options: ReadJsonBodyOptions = {},
): Promise<T> {
  return readJsonBodyWithPolicy<T>(req, false, options);
}
