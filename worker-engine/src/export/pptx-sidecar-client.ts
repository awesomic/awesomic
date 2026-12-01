/**
 * HTTP client for the PPTX sidecar.
 *
 * The worker calls this; the sidecar is a Python container speaking JSON in,
 * .pptx bytes out. Hard-fail semantics — no fallback. Spec-level failures
 * (RenderError on the sidecar) surface as `PptxRenderError` which the route
 * maps to 422; transport / sidecar-down failures surface as
 * `PptxSidecarUnavailable` mapped to 503.
 *
 * Retry policy: only retry on 5xx (sidecar internal blip), never on 4xx
 * (the spec is wrong — retrying makes it worse). One retry max with 500ms
 * backoff to avoid stretching the worker's 90s HTTP cap.
 */

import { createLogger } from "@/shared/logger.ts";

const log = createLogger("pptx-sidecar-client");

const DEFAULT_SIDECAR_URL = "http://pptx-sidecar:8000";
/** Total per-call ceiling: render time + network + retry. Worker's outer HTTP
 *  budget is ~80s, so cap below that. */
const REQUEST_TIMEOUT_MS = 60_000;
const RETRY_BACKOFF_MS = 500;

export class PptxSidecarUnavailable extends Error {
  readonly code = "pptx_sidecar_unavailable" as const;
  constructor(public readonly reason?: unknown) {
    super("PPTX sidecar is not reachable — check that the pptx-sidecar service is up");
    this.name = "PptxSidecarUnavailable";
  }
}

export class PptxRenderError extends Error {
  readonly code = "pptx_render_failed" as const;
  constructor(message: string) {
    super(message);
    this.name = "PptxRenderError";
  }
}

export interface SlideElement {
  type: "text" | "image" | "rect";
  x: number;
  y: number;
  width: number;
  height: number;
  // Text-only:
  content?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  fontStyle?: string;
  color?: string;
  align?: "left" | "right" | "center" | "justify";
  // Image-only:
  src?: string;
  // Rect-only:
  fillColor?: string;
  // image + rect: 0..1, omitted = fully opaque.
  opacity?: number;
}

export interface SlideSpec {
  width: number;
  height: number;
  /** Optional slide-level background colour (#rrggbb). Used for body bg. */
  backgroundColor?: string;
  elements: SlideElement[];
}

export interface RenderPptxRequest {
  slides: SlideSpec[];
  /**
   * Read-only mode — sidecar applies `<a:spLocks/>` (or `<a:picLocks/>` for
   * pictures) to every shape so PowerPoint forbids move / resize / text-edit.
   * The visual stays pixel-identical to the editable export; only mutation
   * is blocked. Used by the `pptx_screens` renderer for native PPTX runs,
   * where we DON'T want to flatten through Chromium just to mark "read-only".
   */
  lockShapes?: boolean;
}

function getSidecarUrl(): string {
  return process.env.PPTX_SIDECAR_URL ?? DEFAULT_SIDECAR_URL;
}

async function attemptOnce(body: string, signal: AbortSignal): Promise<Uint8Array> {
  const url = `${getSidecarUrl()}/render-pptx`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal,
    });
  } catch (err) {
    throw new PptxSidecarUnavailable(err);
  }

  if (res.ok) {
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  // Non-OK: try to parse the JSON envelope our sidecar returns.
  let detail: { error?: unknown; code?: unknown } = {};
  try {
    detail = (await res.json()) as { error?: unknown; code?: unknown };
  } catch {
    // Body wasn't JSON — leave detail empty.
  }
  const errMsg = typeof detail.error === "string" ? detail.error : `sidecar returned HTTP ${res.status}`;

  if (res.status >= 500) {
    // 5xx — re-thrown as a transient error so the retry path can handle it.
    const err = new PptxSidecarUnavailable(errMsg);
    (err as PptxSidecarUnavailable & { transient?: boolean }).transient = true;
    throw err;
  }
  // 4xx — deterministic failure. Don't retry.
  throw new PptxRenderError(errMsg);
}

/**
 * Render a slide spec to PPTX bytes. Single retry on transient 5xx.
 * Aborted via the caller's signal; the worker's outer abort wraps this.
 *
 * Pre-flight abort check: if the caller's signal is already aborted we throw
 * immediately, without firing a fresh fetch + 60s REQUEST_TIMEOUT_MS. The
 * pptx-screens renderer uses a single jobAbort controller for the screenshot
 * loop and the sidecar call; if the 80s job deadline trips between the last
 * screenshot and this call, starting a new 60s sidecar request would blow the
 * worker's 90s outer HTTP cap.
 */
export interface RenderPptxOptions {
  /** Override the 500 ms transient-retry backoff. Tests pass 5 ms. */
  retryBackoffMs?: number;
}

export async function renderPptx(
  req: RenderPptxRequest,
  signal: AbortSignal,
  options: RenderPptxOptions = {},
): Promise<Uint8Array> {
  if (signal.aborted) {
    throw new PptxSidecarUnavailable("aborted before request");
  }
  const body = JSON.stringify(req);
  const retryBackoffMs = options.retryBackoffMs ?? RETRY_BACKOFF_MS;

  // First attempt under a per-call timeout.
  const innerCtrl = new AbortController();
  const timer = setTimeout(() => innerCtrl.abort(), REQUEST_TIMEOUT_MS);
  const onCallerAbort = () => innerCtrl.abort();
  signal.addEventListener("abort", onCallerAbort, { once: true });

  try {
    try {
      return await attemptOnce(body, innerCtrl.signal);
    } catch (err) {
      const transient =
        err instanceof PptxSidecarUnavailable && (err as PptxSidecarUnavailable & { transient?: boolean }).transient;
      if (!transient) throw err;
      log.warn("pptx sidecar transient failure — retrying once", { error: String(err) });
    }

    if (signal.aborted) throw new PptxSidecarUnavailable("aborted before retry");
    await new Promise((r) => setTimeout(r, retryBackoffMs));
    return await attemptOnce(body, innerCtrl.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onCallerAbort);
  }
}

/** Health-check ping — used by tests / startup probes. Returns false on any error. */
export async function pingSidecar(): Promise<boolean> {
  try {
    const res = await fetch(`${getSidecarUrl()}/health`, { signal: AbortSignal.timeout(5_000) });
    return res.ok;
  } catch {
    return false;
  }
}
