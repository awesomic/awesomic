import { GALLERY_BUNDLE_DIGEST_PATTERN, parseGalleryArtifactPath } from "@/api/lib/gallery-artifact-path.ts";
import {
  confineGalleryPreviewFile,
  galleryPreviewTokenKey,
  splitGalleryPreviewPath,
  verifyGalleryPreviewToken,
} from "@/api/lib/gallery-preview-token.ts";
import type { PgPool } from "@/db/pool.ts";
import { galleryFrozenContentDir, loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import { ARTIFACT_PATHS, isValidUUID, NotFoundError } from "@/shared/index.ts";
import type { AuthContext, AuthHandler } from "./middleware/auth.ts";
import { errorToResponse } from "./middleware/error-handler.ts";
import { requireArtifactRootViewer, requireTaskViewer } from "./middleware/require-owner.ts";
import {
  getArtifactRootId,
  getTaskPreviewTaskId,
  isGalleryArtifactPath,
  isTaskPreviewArtifactPath,
} from "./routes/artifact-static.ts";

type WithAuth = (handler: AuthHandler) => (req: Request) => Promise<Response>;

interface ArtifactAccessGuardsDeps {
  pool: PgPool;
  withAuth: WithAuth;
  /** Where frozen Trends copies live; the preview gate serves from it. */
  galleryPublishRoot?: string;
  /** The preview-token signing key; throws when the worker has no key material. */
  galleryPreviewKey?: () => Uint8Array;
  now?: () => number;
}

export interface ArtifactAccessGuards {
  authorizeArtifactStaticPath(req: Request, relPath: string): Promise<Response | null>;
  checkArtifactAccess(req: Request, artifactRootId: string): Promise<Response | null>;
  /**
   * `gallery-preview/<token>/<path>`: the file inside the frozen copy the
   * token is bound to, or the 404 to send. Owner/admin live preview only.
   */
  resolveGalleryPreviewFile(relPath: string): Promise<{ filePath: string } | Response>;
}

export function createArtifactAccessGuards({
  pool,
  withAuth,
  galleryPublishRoot = loadGalleryPublishConfig().publishRoot,
  galleryPreviewKey = galleryPreviewTokenKey,
  now = Date.now,
}: ArtifactAccessGuardsDeps): ArtifactAccessGuards {
  // A legacy run folder (`<runId>/**`, its manifest, archive and PDF) is never
  // public because a Trend points at it: only its viewers read it over HTTP.
  // The worker's own renderers read these files from disk, never through here.
  async function checkArtifactAccess(req: Request, artifactRootId: string): Promise<Response | null> {
    try {
      await withAuth(async (_req: Request, ctx: AuthContext) => {
        await requireArtifactRootViewer(pool, artifactRootId, ctx);
        return new Response(null, { status: 204 });
      })(req);
      return null;
    } catch (err: unknown) {
      const statusCode = errorStatusCode(err);
      const message = err instanceof Error ? err.message : "Authentication required";
      return new Response(
        JSON.stringify({
          error: err instanceof Error ? err.name : "UnauthorizedError",
          code: statusCode === 404 ? "NOT_FOUND" : statusCode === 403 ? "FORBIDDEN" : "UNAUTHORIZED",
          message,
          statusCode,
        }),
        { status: statusCode, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  async function authorizePrivateImport(req: Request, importId: string): Promise<Response | null> {
    const ctx = await extractRequiredAuthContext(req);
    if (ctx instanceof Response) return ctx;
    try {
      const result = await pool.query<{ task_id: string }>(`SELECT task_id FROM imports WHERE id = $1`, [importId]);
      const row = result.rows[0];
      if (!row) throw new NotFoundError("Import", importId);
      await requireTaskViewer(pool, row.task_id, ctx);
      return null;
    } catch (err) {
      return errorToResponse(err);
    }
  }

  /**
   * Below `gallery/`: a frozen copy's files are read only by the worker itself
   * (cover renderer, screenshot capture) from disk — never over HTTP, whatever
   * the item's state. A legacy screenshot thumbnail is public while
   * its trend is published and approved, and otherwise only to its submitter
   * or an admin. Everything else there (the publish state file) is a 404.
   */
  async function authorizeGalleryArtifactPath(req: Request, relPath: string): Promise<Response | null> {
    const parsed = parseGalleryArtifactPath(relPath);
    if (parsed.kind === "publish-bundle") return notFound();
    if (parsed.kind === "other") return notFound();

    const item = await pool.query<{ published: boolean; submitted_by: string | null }>(
      `SELECT (is_published = TRUE AND status = 'approved') AS published, submitted_by::text
         FROM gallery_items WHERE id = $1`,
      [parsed.galleryItemId],
    );
    const row = item.rows[0];
    if (!row) return notFound();
    if (row.published) return null;
    const ctx = await optionalAuthContext(req);
    if (ctx && (ctx.userRole === "admin" || (ctx.userId && ctx.userId === row.submitted_by))) return null;
    return notFound();
  }

  async function resolveGalleryPreviewFile(relPath: string): Promise<{ filePath: string } | Response> {
    const split = splitGalleryPreviewPath(relPath);
    if (!split) return notFound();
    let key: Uint8Array;
    try {
      key = galleryPreviewKey();
    } catch {
      // No key material: nothing was ever issued, so nothing is accepted.
      return notFound();
    }
    const claims = verifyGalleryPreviewToken(key, split.token, now());
    if (!claims) return notFound();
    const publish = await pool.query<{ manifest_hash: string | null }>(
      `SELECT manifest_hash FROM gallery_publishes
        WHERE id = $1 AND gallery_item_id = $2 AND status = 'ready'`,
      [claims.publishId, claims.itemId],
    );
    const digest = publish.rows[0]?.manifest_hash;
    if (!digest || !GALLERY_BUNDLE_DIGEST_PATTERN.test(digest)) return notFound();
    const filePath = await confineGalleryPreviewFile(
      galleryFrozenContentDir(galleryPublishRoot, claims.itemId, digest),
      split.encodedPath,
    );
    return filePath ? { filePath } : notFound();
  }

  async function optionalAuthContext(req: Request): Promise<AuthContext | null> {
    const ctx = await extractRequiredAuthContext(req);
    return ctx instanceof Response ? null : ctx;
  }

  async function authorizeArtifactStaticPath(req: Request, relPath: string): Promise<Response | null> {
    // Task previews are a task-scoped private surface: the viewer gate decides,
    // never the shape of the request.
    if (isTaskPreviewArtifactPath(relPath)) {
      const taskId = getTaskPreviewTaskId(relPath);
      if (!taskId) return jsonError({ error: "Bad Request", code: "BAD_REQUEST" }, 400);
      return checkArtifactAccess(req, taskId);
    }

    if (isGalleryArtifactPath(relPath)) return authorizeGalleryArtifactPath(req, relPath);

    const artifactRootId = getArtifactRootId(relPath);
    if (artifactRootId) return checkArtifactAccess(req, artifactRootId);

    const [firstSegment, secondSegment] = relPath.split("/");
    if (firstSegment === ARTIFACT_PATHS.IMPORTS_DIR) {
      if (!secondSegment || !isValidUUID(secondSegment)) {
        return jsonError({ error: "Bad Request", code: "BAD_REQUEST" }, 400);
      }
      return authorizePrivateImport(req, secondSegment);
    }

    return jsonError({ error: "Bad Request", code: "BAD_REQUEST" }, 400);
  }

  async function extractRequiredAuthContext(req: Request): Promise<AuthContext | Response> {
    let captured: AuthContext | null = null;
    try {
      await withAuth(async (_req: Request, ctx: AuthContext) => {
        captured = ctx;
        return new Response(null, { status: 204 });
      })(req);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Authentication required";
      return jsonError({ error: "UnauthorizedError", code: "UNAUTHORIZED", message, statusCode: 401 }, 401);
    }
    if (!captured) {
      return jsonError({ error: "UnauthorizedError", code: "UNAUTHORIZED", statusCode: 401 }, 401);
    }
    return captured;
  }

  return {
    authorizeArtifactStaticPath,
    checkArtifactAccess,
    resolveGalleryPreviewFile,
  };
}

function notFound(): Response {
  return jsonError({ error: "Not Found", code: "NOT_FOUND" }, 404);
}

function errorStatusCode(err: unknown): number {
  if (typeof err === "object" && err !== null && "statusCode" in err) {
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number") return statusCode;
  }
  return 401;
}

function jsonError(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
