import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { withExportLock } from "@/export/coalesce.ts";
import { PptxRenderError, PptxSidecarUnavailable } from "@/export/pptx-sidecar-client.ts";
import { TOTAL_JOB_TIMEOUT_MS } from "@/export/renderer-helpers.ts";
import {
  PptxAssetUnavailableError,
  PptxJobTimeoutError,
  renderScreenshotPptxBytes,
} from "@/export/renderers/pptx-screens.ts";
import {
  openV2PresentationSource,
  V2_PRESENTATION_EXPORT_BODY_MAX_BYTES,
  type V2PresentationSource,
} from "@/export/v2-presentation-source.ts";
import { sharedExportSemaphore } from "@/presentations/pdf-export-service.ts";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "@/shared/html-asset-refs.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";

const PPTX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const MAX_RENDER_INPUT_ASSETS = 4_096;
const log = createLogger("agent-session-presentation-export");

interface PresentationExportDeps {
  openSource?: typeof openV2PresentationSource;
  render?: (input: {
    slides: V2PresentationSource["slides"];
    signal: AbortSignal;
    resolveAsset: V2PresentationSource["resolveAsset"];
  }) => Promise<Uint8Array>;
}

function parseRequest(req: Request): { sessionId: string; bodyPromise: Promise<{ bundleRoot: string }> } {
  const url = new URL(req.url);
  if (url.search !== "") throw new ValidationError("presentation export does not accept query parameters");
  const match = /^\/agent\/sessions\/([0-9a-f-]+)\/presentation-export$/i.exec(url.pathname);
  const sessionId = match?.[1] ?? "";
  if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
  return {
    sessionId,
    bodyPromise: readJsonBody<unknown>(req, { maxBytes: V2_PRESENTATION_EXPORT_BODY_MAX_BYTES }).then((body) => {
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new ValidationError("request body must be an object");
      const object = body as Record<string, unknown>;
      if (Object.keys(object).length !== 1 || !("bundle_root" in object)) {
        throw new ValidationError("request body must contain only bundle_root");
      }
      if (typeof object.bundle_root !== "string") throw new ValidationError("bundle_root must be a string");
      return { bundleRoot: object.bundle_root };
    }),
  };
}

function safePresentationFilename(title: string | null, bundleRoot: string): string {
  const fallback = bundleRoot ? posix.basename(bundleRoot) : "presentation";
  const source = title?.trim() || fallback;
  const stem = source
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 100)
    .replace(/[._-]+$/g, "");
  return `${stem || "presentation"}.pptx`;
}

function mapRenderError(error: unknown): never {
  if (error instanceof WorkerError && error.code.startsWith("PRESENTATION_SOURCE_")) throw error;
  if (error instanceof PptxAssetUnavailableError) {
    throw new WorkerError("The persisted presentation source is invalid.", "PRESENTATION_SOURCE_INVALID", 422);
  }
  if (error instanceof PptxSidecarUnavailable) {
    throw new WorkerError("PowerPoint rendering is temporarily unavailable.", "PPTX_SIDECAR_UNAVAILABLE", 503);
  }
  if (error instanceof PptxJobTimeoutError) {
    throw new WorkerError("PowerPoint rendering timed out.", "PPTX_JOB_TIMEOUT", 504);
  }
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
    throw new WorkerError("PowerPoint rendering timed out.", "PPTX_JOB_TIMEOUT", 504);
  }
  if (error instanceof PptxRenderError) {
    throw new WorkerError("PowerPoint rendering failed.", "PPTX_RENDER_FAILED", 502);
  }
  throw new WorkerError("PowerPoint rendering failed.", "PPTX_RENDER_FAILED", 502);
}

function invalidPresentationSource(): never {
  throw new WorkerError("The persisted presentation source is invalid.", "PRESENTATION_SOURCE_INVALID", 422);
}

function workspacePathFromSyntheticUrl(rawUrl: string): string {
  try {
    return decodeURIComponent(new URL(rawUrl).pathname.replace(/^\/+/, ""));
  } catch {
    return "";
  }
}

async function presentationRenderIdentity(sessionId: string, source: V2PresentationSource): Promise<string> {
  const hash = createHash("sha256").update(sessionId).update("\0").update(source.bundleRoot);
  const pendingAssets: string[] = [];
  for (const slide of source.slides) {
    hash.update("\0").update(slide.workspacePath).update("\0").update(slide.baseHref).update("\0").update(slide.html);
    for (const ref of extractLocalAssetRefs(slide.html, {
      sourcePath: slide.workspacePath,
      includeRootAbsolute: true,
    })) {
      pendingAssets.push(new URL(ref, slide.baseHref).toString());
    }
  }

  const seenAssets = new Set<string>();
  for (let index = 0; index < pendingAssets.length; index += 1) {
    const assetUrl = pendingAssets[index];
    if (!assetUrl || seenAssets.has(assetUrl)) continue;
    if (seenAssets.size >= MAX_RENDER_INPUT_ASSETS) invalidPresentationSource();
    seenAssets.add(assetUrl);

    const asset = await source.resolveAsset(assetUrl);
    hash.update("\0asset\0").update(assetUrl);
    if (!asset) {
      hash.update("\0missing");
      continue;
    }
    hash.update("\0").update(asset.contentType).update("\0").update(asset.body);

    const mediaType = asset.contentType.split(";", 1)[0]?.trim().toLowerCase();
    const sourcePath = workspacePathFromSyntheticUrl(assetUrl);
    if (mediaType === "text/css") {
      const css = Buffer.from(asset.body).toString("utf8");
      for (const ref of extractLocalCssAssetRefs(css, { sourcePath, includeRootAbsolute: true })) {
        pendingAssets.push(new URL(ref, assetUrl).toString());
      }
    } else if (mediaType === "text/javascript" || mediaType === "application/javascript") {
      const script = Buffer.from(asset.body).toString("utf8");
      for (const ref of extractLocalAssetRefs(`<script>${script}</script>`, {
        sourcePath,
        includeRootAbsolute: true,
      })) {
        pendingAssets.push(new URL(ref, assetUrl).toString());
      }
    }
  }
  return `v2-pptx:${hash.digest("hex")}`;
}

export function createAgentSessionPresentationExportHandler(
  pool: PgPool,
  store: AgentSessionStore,
  deps: PresentationExportDeps = {},
) {
  const openSource = deps.openSource ?? openV2PresentationSource;
  const render = deps.render ?? renderScreenshotPptxBytes;
  return async function handleAgentSessionPresentationExport(req: Request, ctx: AuthContext): Promise<Response> {
    const parsed = parseRequest(req);
    const { bundleRoot } = await parsed.bodyPromise;
    await requireAgentSessionViewer(pool, parsed.sessionId, ctx);
    const session = await store.getById(parsed.sessionId);
    if (!session) throw new NotFoundError("Session", parsed.sessionId);
    const taskResult = await pool.query<{ title: string | null }>("SELECT title FROM tasks WHERE id = $1", [
      session.task_id,
    ]);
    const task = taskResult.rows[0];
    if (!task) throw new NotFoundError("Task", session.task_id);

    const source = await openSource({ pool, session, bundleRoot });
    try {
      let pptx: Uint8Array;
      try {
        const renderIdentity = await presentationRenderIdentity(session.id, source);
        pptx = await withExportLock(renderIdentity, async () => {
          const deadline = AbortSignal.timeout(TOTAL_JOB_TIMEOUT_MS);
          await sharedExportSemaphore.acquire(deadline);
          try {
            return await render({ slides: source.slides, signal: deadline, resolveAsset: source.resolveAsset });
          } finally {
            sharedExportSemaphore.release();
          }
        });
      } catch (error) {
        mapRenderError(error);
      }
      await source.assertUnchanged();
      if (pptx.byteLength < 4 || pptx[0] !== 0x50 || pptx[1] !== 0x4b || pptx[2] !== 0x03 || pptx[3] !== 0x04) {
        throw new WorkerError("PowerPoint rendering failed.", "PPTX_RENDER_FAILED", 502);
      }
      const filename = safePresentationFilename(task.title, source.bundleRoot);
      const pptxSha256 = createHash("sha256").update(pptx).digest("hex");
      const bundleIdentity = createHash("sha256").update(source.bundleRoot).digest("hex");
      log.info("v2 presentation export ready", {
        session_id: session.id,
        task_id: session.task_id,
        slide_count: source.slides.length,
        bundle_identity: bundleIdentity,
        output_size: pptx.byteLength,
        pptx_sha256: pptxSha256,
      });
      const responseBytes = new Uint8Array(pptx.byteLength);
      responseBytes.set(pptx);
      return new Response(responseBytes, {
        status: 200,
        headers: {
          "Content-Type": PPTX_CONTENT_TYPE,
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(pptx.byteLength),
          "Cache-Control": "no-store",
          Pragma: "no-cache",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } finally {
      source.close();
    }
  };
}
