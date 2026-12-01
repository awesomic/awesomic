import { closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { handleManifest, manifestRunIdFromPath } from "@/artifact-manifest/manifest.ts";
import type { PgPool } from "@/db/pool.ts";
import { serveGalleryCover } from "@/gallery-covers/serving.ts";
import { ARTIFACT_PATHS, WorkerError } from "@/shared/index.ts";
import type { Logger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { streamOpenedFile } from "./lib/descriptor-bound-file.ts";
import { GALLERY_PREVIEW_ARTIFACT_PREFIX } from "./lib/gallery-preview-token.ts";
import { parseByteRange } from "./lib/http-range.ts";
import { buildArtifactFolderArchive } from "./routes/artifact-archive.ts";
import {
  artifactFile,
  artifactStaticHeaders,
  openArtifactRootFile,
  resolveArtifactFileWithFallback,
  shouldServeDeckTokensFallback,
} from "./routes/artifact-static.ts";
import type { ArtifactAccessGuards } from "./server-artifact-access.ts";

const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

interface ArtifactRequestHandlersDeps {
  artifactAccess: ArtifactAccessGuards;
  pool: PgPool;
  storage?: StorageDriver;
}

export interface ArtifactRequestHandlers {
  handle(req: Request, method: string, pathname: string, log: Logger): Promise<Response>;
}

export function createArtifactRequestHandlers({
  artifactAccess,
  pool,
  storage = getStorageDriver(),
}: ArtifactRequestHandlersDeps): ArtifactRequestHandlers {
  async function handle(req: Request, method: string, pathname: string, log: Logger): Promise<Response> {
    if (method === "GET" && pathname.endsWith("/manifest.json")) {
      return handleManifestRequest(req, pathname);
    }
    if (method === "GET" && pathname.endsWith("/export/pdf")) {
      return handlePresentationPdfExport(req, pathname);
    }
    if (method === "GET" && pathname.endsWith("/archive.zip")) {
      return handleArchiveZip(req, pathname, log);
    }
    return handleStaticArtifact(req, method, pathname);
  }

  async function handleManifestRequest(req: Request, pathname: string): Promise<Response> {
    const manifestRunId = manifestRunIdFromPath(pathname);
    if (manifestRunId) {
      const authErr = await artifactAccess.checkArtifactAccess(req, manifestRunId);
      if (authErr) return authErr;
    }
    return handleManifest(req, pool);
  }

  async function handlePresentationPdfExport(req: Request, pathname: string): Promise<Response> {
    const pdfPathMatch = pathname.match(/\/artifacts\/([^/]+)\/export\/pdf$/);
    const pdfRunId = pdfPathMatch?.[1];
    if (!pdfRunId || pdfRunId.includes("..")) {
      return jsonError({ error: "Bad Request", code: "BAD_REQUEST" }, 400);
    }

    const authErr = await artifactAccess.checkArtifactAccess(req, pdfRunId);
    if (authErr) return authErr;

    const { createPresentationPdfHandler } = await import("./routes/presentation-pdf.ts");
    const handler = createPresentationPdfHandler(pool);
    return handler(req);
  }

  async function handleArchiveZip(req: Request, pathname: string, log: Logger): Promise<Response> {
    const segments = pathname.slice("/artifacts/".length, -"/archive.zip".length).split("/");
    const [runId, phase] = segments;

    if (!runId || !phase || runId === "." || phase === "." || runId.includes("..") || phase.includes("..")) {
      return jsonError({ error: "Bad Request", code: "BAD_REQUEST" }, 400);
    }

    const authErr = await artifactAccess.checkArtifactAccess(req, runId);
    if (authErr) return authErr;

    try {
      // Built in-process from descriptors (`buildArtifactFolderArchive`), never by an
      // external `zip` that follows links: a run or task folder can be a legacy
      // task-mode chat's own tree, with its provider state beside the archived folder.
      const archive = await buildArtifactFolderArchive(join(ARTIFACTS_DIR, runId), phase);
      if (archive.kind === "forbidden") return jsonError({ error: "Forbidden", code: "FORBIDDEN" }, 403);
      if (archive.kind === "not_found") return jsonError({ error: "Not Found", code: "NOT_FOUND" }, 404);
      if (archive.kind === "too_large") {
        // The project Files archive's refusal, body included.
        return jsonError(new WorkerError(archive.message, "ARCHIVE_TOO_LARGE", 413).toJSON(), 413);
      }

      // Streamed: the length is known only once the last member is compressed.
      return new Response(archive.stream, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="landing-page.zip"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      log.error("ZIP archive error", { error: String(err) });
      return jsonError({ error: "Internal error", code: "INTERNAL_ERROR" }, 500);
    }
  }

  /**
   * `/artifacts/gallery-preview/<token>/<path>` — an owner's or admin's live
   * preview of a Trend's frozen copy. Never cached, never indexed; readable
   * cross-origin because the sandboxed preview frame has an opaque origin.
   */
  async function handleGalleryPreview(req: Request, method: string, relPath: string): Promise<Response> {
    const resolved = await artifactAccess.resolveGalleryPreviewFile(relPath);
    if (resolved instanceof Response) return resolved;
    const file = artifactFile(resolved.filePath);
    const headers = artifactStaticHeaders({
      request: req,
      contentType: file.type,
      cacheControl: "private, no-store",
      anyOriginMayRead: true,
      ...(method === "HEAD" ? { contentLength: file.size } : {}),
    });
    headers.set("X-Robots-Tag", "noindex, nofollow");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(method === "HEAD" ? null : file, { status: 200, headers });
  }

  async function handleStaticArtifact(req: Request, method: string, pathname: string): Promise<Response> {
    const relPath = pathname.slice("/artifacts/".length);
    if (relPath === GALLERY_PREVIEW_ARTIFACT_PREFIX || relPath.startsWith(`${GALLERY_PREVIEW_ARTIFACT_PREFIX}/`)) {
      return handleGalleryPreview(req, method, relPath);
    }
    const galleryCover = await serveGalleryCover({ req, relPath, pool, storage });
    if (galleryCover) return galleryCover;
    const authErr = await artifactAccess.authorizeArtifactStaticPath(req, relPath);
    if (authErr) return authErr;

    const resolved = await resolveArtifactFileWithFallback(ARTIFACTS_DIR, relPath);
    if (resolved.kind === "forbidden") {
      return jsonError({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    }
    if (resolved.kind === "not_found") return artifactNotFound(req, relPath);
    const rootFile = await openArtifactRootFile(ARTIFACTS_DIR, resolved.filePath);
    if (rootFile.kind === "forbidden") {
      return jsonError({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    }
    if (rootFile.kind === "not_found") return artifactNotFound(req, relPath);
    if (rootFile.kind === "found") return serveOpenedArtifact(req, method, rootFile, resolved.file.type);

    const cacheHeader = "no-cache, must-revalidate";
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: artifactStaticHeaders({
          request: req,
          contentType: resolved.file.type,
          contentLength: resolved.file.size,
          cacheControl: cacheHeader,
        }),
      });
    }

    return new Response(resolved.file, {
      headers: artifactStaticHeaders({
        request: req,
        contentType: resolved.file.type,
        cacheControl: cacheHeader,
      }),
    });
  }

  function artifactNotFound(req: Request, relPath: string): Response {
    if (shouldServeDeckTokensFallback(ARTIFACTS_DIR, relPath)) {
      return new Response(":root {}\n", {
        status: 200,
        headers: artifactStaticHeaders({
          request: req,
          contentType: "text/css; charset=utf-8",
          cacheControl: "no-cache, must-revalidate",
        }),
      });
    }
    return jsonError({ error: "Not Found", code: "NOT_FOUND" }, 404);
  }

  return { handle };
}

/**
 * Answers from a descriptor `openArtifactRootFile` already validated, never by
 * reopening the name. A Range request gets its part, as `Bun.file` responses do,
 * and every answer advertises `Accept-Ranges` like the Files route's.
 */
function serveOpenedArtifact(
  req: Request,
  method: string,
  file: { fd: number; size: number },
  contentType: string,
): Response {
  const cacheControl = "no-cache, must-revalidate";
  if (method === "HEAD") {
    closeSync(file.fd);
    const headers = artifactStaticHeaders({ request: req, contentType, contentLength: file.size, cacheControl });
    headers.set("Accept-Ranges", "bytes");
    return new Response(null, { status: 200, headers });
  }
  const rangeHeader = req.headers.get("Range");
  if (rangeHeader && file.size > 0) {
    const range = parseByteRange(rangeHeader, file.size);
    if (!range) {
      closeSync(file.fd);
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}` } });
    }
    const headers = artifactStaticHeaders({
      request: req,
      contentType,
      contentLength: range.end - range.start + 1,
      cacheControl,
    });
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${file.size}`);
    headers.set("Accept-Ranges", "bytes");
    return new Response(streamOpenedFile(file.fd, range), { status: 206, headers });
  }
  const headers = artifactStaticHeaders({ request: req, contentType, contentLength: file.size, cacheControl });
  headers.set("Accept-Ranges", "bytes");
  return new Response(streamOpenedFile(file.fd), { headers });
}

function jsonError(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
