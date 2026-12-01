/**
 * Figma REST API + oEmbed client.
 *
 * Two-tier access:
 *  - oEmbed (`figma.com/api/oembed?url=...`) — no auth, returns title +
 *    thumbnail. Works for any public/shared link. First fallback when a
 *    team has no PAT configured.
 *  - REST API (`api.figma.com/v1/...`) — requires X-Figma-Token header
 *    (Personal Access Token). Used for full file structure + frame
 *    image export.
 *
 * URL formats Figma uses today (2026):
 *   https://www.figma.com/file/<KEY>/<slug>
 *   https://www.figma.com/design/<KEY>/<slug>
 *   https://www.figma.com/proto/<KEY>/<slug>
 *   https://www.figma.com/board/<KEY>/<slug>   (FigJam)
 *
 * The `node-id` query param is intentionally preserved when present —
 * it's how Figma deep-links to a frame, and our agents need it for
 * targeted image exports.
 */

const FIGMA_REST_BASE = "https://api.figma.com";
const FIGMA_OEMBED_BASE = "https://www.figma.com/api/oembed";

interface FigmaUrlParts {
  fileKey: string;
  nodeId: string | null;
  /** "file" | "design" | "proto" | "board" — preserved for analytics. */
  kind: string;
}

interface FigmaOEmbed {
  title: string;
  thumbnailUrl: string | null;
  authorName: string | null;
}

interface FigmaFileMeta {
  fileKey: string;
  name: string;
  thumbnailUrl: string | null;
  lastModified: string | null;
  frameCount: number | null;
  /** Set when REST API was used; oEmbed-only responses leave it null. */
  documentVersion: string | null;
}

export interface FigmaFrameSummary {
  id: string;
  name: string;
  /** Path through the document: "Page 1 / Hero / CTA". */
  path: string;
}

/**
 * Parse a Figma URL into its file_key + optional node_id. Returns null
 * if the URL is not a recognisable figma.com link.
 */
export function parseFigmaUrl(input: string): FigmaUrlParts | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "www.figma.com" && host !== "figma.com") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const kind = segments[0]?.toLowerCase() ?? "";
  if (!["file", "design", "proto", "board"].includes(kind)) return null;
  const fileKey = segments[1] ?? "";
  // Figma keys are alnum, typically 16-32 chars. Reject anything that
  // doesn't smell like a key so we don't paste-poison the metadata cache.
  if (!/^[A-Za-z0-9]{10,64}$/.test(fileKey)) return null;
  const nodeIdRaw = url.searchParams.get("node-id");
  const nodeId = nodeIdRaw && /^[0-9]+[-:][0-9]+$/.test(nodeIdRaw) ? nodeIdRaw : null;
  return { fileKey, nodeId, kind };
}

/**
 * Canonical figma URL for a parsed key (used to dedupe variants of the
 * same link the user might paste — `/file/X` vs `/design/X?node-id=...`).
 */
export function canonicalFigmaUrl(parts: FigmaUrlParts): string {
  return `https://www.figma.com/${parts.kind}/${parts.fileKey}`;
}

/**
 * No-auth Figma oEmbed fetch. Returns null on any non-2xx so callers
 * can fall through to a "we have a link but no preview" UI state.
 */
export async function fetchFigmaOEmbed(input: { url: string; signal?: AbortSignal }): Promise<FigmaOEmbed | null> {
  const target = new URL(FIGMA_OEMBED_BASE);
  target.searchParams.set("url", input.url);
  const res = await fetch(target.toString(), {
    headers: { Accept: "application/json" },
    signal: input.signal,
  });
  if (!res.ok) return null;
  const json = (await res.json()) as unknown;
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title : "";
  const thumbnailUrl = typeof obj.thumbnail_url === "string" ? obj.thumbnail_url : null;
  const authorName = typeof obj.author_name === "string" ? obj.author_name : null;
  if (!title) return null;
  return { title, thumbnailUrl, authorName };
}

interface RestFetchInput {
  path: string;
  pat: string;
  /**
   * Auth kind. PAT uses `X-Figma-Token`; OAuth tokens MUST use
   * `Authorization: Bearer <token>` per Figma docs. Default: "pat" for
   * legacy callers that pass `pat: <token>` from team_pat_encrypted.
   */
  authKind?: "pat" | "oauth";
  signal?: AbortSignal;
  /** Override sleep — set to no-op in tests. Default: real timer. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Override fetch — set to mock in tests. Default: global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Override retry budget. Default = `RETRY_BACKOFF_MS.length + 1` (4 total
   * attempts). Set to 1 for user-facing flows where fast-failing to a status-
   * based fallback (e.g. 429→oEmbed) beats a 23s retry chain.
   */
  maxAttempts?: number;
}

/**
 * Retry budget: 4 attempts total (1 try + 3 retries) covering Figma's
 * leaky-bucket. Backoff matches `Retry-After` when present; otherwise
 * exponential 2s / 6s / 15s. Total worst-case wait ~23s — well under
 * the agent's step timeout but enough to escape a typical 429 window.
 *
 * Retried statuses: 429 (rate limit), 500/502/503/504 (transient).
 * NOT retried: 400/401/403/404 (caller bug, not retryable).
 *
 * Background: real-step runs make 3-5 figma calls (researcher list+get
 * + ui_designer list+export). A single 429 used to terminate the agent's
 * "try Figma" branch and fall back to generate_image placeholders.
 */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_BACKOFF_MS = [2_000, 6_000, 15_000];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Race a backoff sleep against the caller's AbortSignal. The retry budget
// (2+6+15=23s) exceeds the route's 15s AbortSignal.timeout — without this,
// abort would fire during a setTimeout and the next fetch() would throw
// AbortError, which is not a FigmaApiError and silently bypassed the
// 429→oEmbed fallback in fetchFigmaMetadata. Round-2 fix, 2026-05-15.
async function racedSleep(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  await Promise.race([
    sleep(ms),
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")), {
        once: true,
      });
    }),
  ]);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number.parseInt(header.trim(), 10);
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
    return seconds * 1000;
  }
  return null;
}

export async function figmaRestFetch<T>({
  path,
  pat,
  authKind,
  signal,
  sleepImpl,
  fetchImpl,
  maxAttempts,
}: RestFetchInput): Promise<T> {
  const sleep = sleepImpl ?? defaultSleep;
  const doFetch = fetchImpl ?? fetch;
  const attemptsResolved = maxAttempts ?? RETRY_BACKOFF_MS.length + 1;
  const headers: Record<string, string> =
    authKind === "oauth"
      ? { Authorization: `Bearer ${pat}`, Accept: "application/json" }
      : { "X-Figma-Token": pat, Accept: "application/json" };
  let lastErr: FigmaApiError | null = null;

  for (let attempt = 0; attempt < attemptsResolved; attempt += 1) {
    let res: Response;
    try {
      res = await doFetch(`${FIGMA_REST_BASE}${path}`, { headers, signal });
    } catch (err) {
      // Caller's deadline aborted mid-fetch. If we already saw a retryable
      // status earlier in the loop, surface THAT so status-based fallbacks
      // (fetchFigmaMetadata → oEmbed for 429) still fire. Otherwise let
      // AbortError propagate so the caller knows the deadline drained.
      if (lastErr) throw lastErr;
      throw err;
    }
    if (res.ok) return (await res.json()) as T;

    const text = await res.text().catch(() => "");
    lastErr = new FigmaApiError(res.status, text || res.statusText);

    if (!RETRYABLE_STATUSES.has(res.status) || attempt === attemptsResolved - 1) {
      throw lastErr;
    }
    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    const wait = retryAfter ?? RETRY_BACKOFF_MS[attempt] ?? 0;
    try {
      await racedSleep(wait, signal, sleep);
    } catch {
      // Signal aborted during backoff. Surface the last retryable status so
      // 429→oEmbed in fetchFigmaMetadata still fires (without this fix, an
      // AbortError reached the route handler and the user-facing add-file
      // flow failed with 500 instead of falling back to a public thumbnail).
      throw lastErr;
    }
  }
  throw lastErr ?? new FigmaApiError(500, "figmaRestFetch: retry loop exited without result");
}

export class FigmaApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(`Figma API ${status}: ${message}`);
    this.name = "FigmaApiError";
  }
}

interface RawFigmaFile {
  name?: string;
  lastModified?: string;
  thumbnailUrl?: string;
  version?: string;
  document?: {
    children?: Array<{
      id?: string;
      name?: string;
      type?: string;
      children?: Array<{
        id?: string;
        name?: string;
        type?: string;
      }>;
    }>;
  };
}

/**
 * Pull file metadata + thumbnail using PAT. Counts the top-level frames
 * across all pages so the UI card can show "12 frames" without an
 * extra round-trip.
 */
export async function fetchFigmaFile({
  fileKey,
  pat,
  authKind,
  signal,
  maxAttempts,
}: {
  fileKey: string;
  pat: string;
  authKind?: "pat" | "oauth";
  signal?: AbortSignal;
  maxAttempts?: number;
}): Promise<{ meta: FigmaFileMeta; frames: FigmaFrameSummary[] }> {
  // `depth=2` keeps the payload small — pages + their direct frames.
  // The REST endpoint walks the entire document by default, which is
  // 100KB+ on real-world files and a waste when we only need names.
  const raw = await figmaRestFetch<RawFigmaFile>({
    path: `/v1/files/${encodeURIComponent(fileKey)}?depth=2`,
    pat,
    authKind,
    signal,
    maxAttempts,
  });
  const frames: FigmaFrameSummary[] = [];
  for (const page of raw.document?.children ?? []) {
    const pageName = page.name ?? "Untitled page";
    for (const child of page.children ?? []) {
      // Whitelist of top-level node types we surface as tiles. Includes raw
      // shape/text nodes (RECTANGLE, BOOLEAN_OPERATION, VECTOR, …) so a file
      // whose first page is a single Boolean-op logo or a stray rectangle
      // still produces a tile instead of an empty grid. Drop deep-children
      // types (LINE, SLICE, REGULAR_POLYGON) — they're rarely intended as
      // primary references and clutter the canvas.
      if (
        child.type !== "FRAME" &&
        child.type !== "COMPONENT" &&
        child.type !== "COMPONENT_SET" &&
        child.type !== "GROUP" &&
        child.type !== "INSTANCE" &&
        child.type !== "SECTION" &&
        child.type !== "BOOLEAN_OPERATION" &&
        child.type !== "RECTANGLE" &&
        child.type !== "VECTOR" &&
        child.type !== "ELLIPSE" &&
        child.type !== "STAR" &&
        child.type !== "TEXT"
      )
        continue;
      if (!child.id || !child.name) continue;
      frames.push({ id: child.id, name: child.name, path: `${pageName} / ${child.name}` });
    }
  }
  return {
    meta: {
      fileKey,
      name: raw.name ?? "Untitled Figma file",
      thumbnailUrl: raw.thumbnailUrl ?? null,
      lastModified: raw.lastModified ?? null,
      frameCount: frames.length,
      documentVersion: raw.version ?? null,
    },
    frames,
  };
}

interface RawFigmaImages {
  err?: string | null;
  images?: Record<string, string | null>;
}

interface FigmaExportResult {
  /** Map of node_id → CDN URL (PNG/SVG/PDF/JPG). Figma URLs expire ~30 days. */
  images: Record<string, string>;
}

/**
 * Render specific nodes as image URLs. Figma's CDN URLs are signed and
 * expire — agents should download + cache immediately if they need
 * the bytes beyond the run.
 */
export async function exportFigmaImages({
  fileKey,
  nodeIds,
  pat,
  authKind,
  format = "png",
  scale = 1,
  signal,
}: {
  fileKey: string;
  nodeIds: string[];
  pat: string;
  authKind?: "pat" | "oauth";
  format?: "png" | "jpg" | "svg" | "pdf";
  scale?: 1 | 2 | 3 | 4;
  signal?: AbortSignal;
}): Promise<FigmaExportResult> {
  if (nodeIds.length === 0) return { images: {} };
  if (nodeIds.length > 100) {
    throw new Error(`exportFigmaImages: refusing batch larger than 100 nodes (got ${nodeIds.length})`);
  }
  const qs = new URLSearchParams({
    ids: nodeIds.join(","),
    format,
    scale: String(scale),
  });
  const raw = await figmaRestFetch<RawFigmaImages>({
    path: `/v1/images/${encodeURIComponent(fileKey)}?${qs.toString()}`,
    pat,
    authKind,
    signal,
  });
  if (raw.err) throw new FigmaApiError(502, raw.err);
  const images: Record<string, string> = {};
  for (const [nodeId, url] of Object.entries(raw.images ?? {})) {
    if (typeof url === "string") images[nodeId] = url;
  }
  return { images };
}

/**
 * Combined entrypoint used by `POST /api/files/figma` — tries REST first
 * when a PAT is provided, falls back to oEmbed otherwise. Always
 * returns something parsable, never throws on oEmbed 404 (returns null).
 */
export async function fetchFigmaMetadata({
  url,
  fileKey,
  token,
  authKind,
  signal,
  maxRestAttempts,
}: {
  url: string;
  fileKey: string;
  token: string | null;
  authKind?: "pat" | "oauth";
  signal?: AbortSignal;
  /**
   * Override REST retry budget. Default = 4 (1 try + 3 backoffs). User-facing
   * flows pass `1` so a single 429 immediately falls through to oEmbed —
   * 23s retry chain is the right budget for agent calls (3-5 figma requests
   * per generation) but terrible UX for "add file" buttons.
   */
  maxRestAttempts?: number;
}): Promise<
  | { source: "rest"; meta: FigmaFileMeta; frames: FigmaFrameSummary[] }
  | { source: "oembed"; meta: FigmaFileMeta; frames: FigmaFrameSummary[] }
  | null
> {
  if (token) {
    try {
      const { meta, frames } = await fetchFigmaFile({
        fileKey,
        pat: token,
        authKind,
        signal,
        maxAttempts: maxRestAttempts,
      });
      return { source: "rest", meta, frames };
    } catch (err) {
      // 403 / 404 = "PAT can't see this file" — try oEmbed for a public
      //               thumbnail before giving up.
      // 429       = rate limit. oEmbed has its own (much higher) budget;
      //               fall through so the add-file flow still completes.
      // 5xx       = transient Figma outage — same idea, prefer thumbnail
      //               over total failure.
      // AbortError = caller's deadline drained during REST retries.
      //               Defense-in-depth: figmaRestFetch already converts
      //               sleep-abort to the last retryable status, but a fresh
      //               signal aborted mid-fetch (first attempt, no lastErr)
      //               reaches here as AbortError. Treat like a retryable
      //               status so the user-facing add-file flow still
      //               completes via oEmbed.
      const retryableStatus = err instanceof FigmaApiError && [403, 404, 429, 500, 502, 503, 504].includes(err.status);
      const isAbort = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
      if (!retryableStatus && !isAbort) throw err;
    }
  }
  // If REST drained the caller's deadline, give oEmbed its own short budget
  // (5s) so the add-file flow returns a public thumbnail instead of 500. This
  // softly extends past the route's 15s ceiling — 20s worst case beats the
  // 25s+ failure the unbounded retry chain produced before this fix.
  const oembedSignal = signal?.aborted ? AbortSignal.timeout(5_000) : signal;
  const oembed = await fetchFigmaOEmbed({ url, signal: oembedSignal });
  if (!oembed) return null;
  return {
    source: "oembed",
    meta: {
      fileKey,
      name: oembed.title,
      thumbnailUrl: oembed.thumbnailUrl,
      lastModified: null,
      frameCount: null,
      documentVersion: null,
    },
    frames: [],
  };
}
