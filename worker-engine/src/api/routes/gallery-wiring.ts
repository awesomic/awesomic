/**
 * Gallery route wiring — the auth/error wrappers and path-parameter extraction
 * that sit between `server-route-entries.ts` and the Gallery handlers.
 *
 * This is the boilerplate half of what used to live inline in `server.ts`.
 * Extracting it keeps `server.ts` from growing another responsibility every
 * time Gallery gains an endpoint.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { matchRunId, notFoundResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertTrendsSubmitEnabled } from "@/gallery-publish/trends-submit-team-flag.ts";
import type { createAgentCwdHandler } from "./agent-cwd.ts";
import { createGalleryHandlers } from "./gallery.ts";
import { createGalleryCoverRerunHandler } from "./gallery-cover-rerun.ts";
import { createGalleryDetectHandler } from "./gallery-detect.ts";
import { createGalleryFilesHandlers } from "./gallery-files.ts";
import { createGalleryLikeHandlers } from "./gallery-likes.ts";
import { createGalleryPreviewLinkHandler } from "./gallery-preview-link.ts";
import { createGallerySectionHandlers } from "./gallery-sections.ts";

type AgentCwd = ReturnType<typeof createAgentCwdHandler>;
type Wrapper = (handler: (req: Request) => Promise<Response> | Response) => (req: Request) => Promise<Response>;
type AuthWrapper = (
  handler: (req: Request, ctx: AuthContext) => Promise<Response>,
) => (req: Request) => Promise<Response>;

export interface GalleryWiringDeps {
  pool: PgPool;
  agentCwd: AgentCwd | null;
  withAuth: AuthWrapper;
  withOptionalAuth: AuthWrapper;
  withErrorHandler: Wrapper;
}

export function createGalleryRouteHandlers(deps: GalleryWiringDeps) {
  const { withAuth, withOptionalAuth, withErrorHandler } = deps;
  const gallery = createGalleryHandlers(deps.pool, deps.agentCwd);
  const handleGalleryCoverRerun = createGalleryCoverRerunHandler({ pool: deps.pool });
  const galleryFiles = createGalleryFilesHandlers(deps.pool);
  const likes = createGalleryLikeHandlers(deps.pool);
  const sections = createGallerySectionHandlers(deps.pool);
  const detect = createGalleryDetectHandler(deps.pool);
  const handleCreatePreviewLink = createGalleryPreviewLinkHandler({ pool: deps.pool });

  /** Wrap an admin handler that needs one `:id` out of the pathname. */
  function withItemId(
    extract: (pathname: string) => string | null,
    handler: (req: Request, ctx: AuthContext, itemId: string) => Promise<Response>,
  ) {
    return withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => {
        const itemId = extract(new URL(req.url).pathname);
        if (!itemId) return Promise.resolve(notFoundResponse());
        return handler(req, ctx, itemId);
      }),
    );
  }

  /**
   * Gate a Trends submission write on the caller's team flag. Reads and withdraw
   * stay open so people can still see and take down what they already sent.
   */
  function withTrendsSubmit<A extends unknown[]>(
    handler: (req: Request, ctx: AuthContext, ...rest: A) => Promise<Response>,
  ): (req: Request, ctx: AuthContext, ...rest: A) => Promise<Response> {
    return async (req, ctx, ...rest) => {
      await assertTrendsSubmitEnabled(deps.pool, ctx.teamId);
      return handler(req, ctx, ...rest);
    };
  }

  return {
    // Public (optional auth: a signed-in viewer only adds `liked_by_me`)
    wrappedListPublished: withErrorHandler(withOptionalAuth((req, ctx) => gallery.handleListPublished(req, ctx))),
    wrappedGetPublished: withErrorHandler(
      withOptionalAuth((req, ctx) => {
        const itemId = matchRunId(new URL(req.url).pathname, "/trends/");
        if (!itemId) return Promise.resolve(notFoundResponse());
        return gallery.handleGetPublished(req, itemId, ctx);
      }),
    ),
    wrappedListTrendSections: withErrorHandler(withOptionalAuth((req, ctx) => sections.handleListSections(req, ctx))),
    wrappedListSimilarTrends: withErrorHandler(
      withOptionalAuth((req, ctx) => {
        const itemId = matchRunId(new URL(req.url).pathname, "/trends/", "/similar");
        if (!itemId) return Promise.resolve(notFoundResponse());
        return sections.handleListSimilar(req, ctx, itemId);
      }),
    ),
    wrappedListPublishedFiles: withErrorHandler((req: Request) => {
      const itemId = matchRunId(new URL(req.url).pathname, "/trends/", "/files");
      if (!itemId) return Promise.resolve(notFoundResponse());
      return galleryFiles.handleListPublishedFiles(req, itemId);
    }),

    // Auth-required
    wrappedSubmitGeneration: withErrorHandler(
      withAuth(withTrendsSubmit((req, ctx) => gallery.handleSubmitGeneration(req, ctx))),
    ),
    wrappedUploadAsset: withErrorHandler(withAuth(withTrendsSubmit((req, ctx) => gallery.handleUploadAsset(req, ctx)))),
    wrappedReplaceUploadedAsset: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)\/upload$/)?.[1] ?? null,
      withTrendsSubmit((req, ctx, itemId: string) => gallery.handleReplaceUploadedAsset(req, ctx, itemId)),
    ),
    wrappedReplaceSubmissionCover: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)\/cover$/)?.[1] ?? null,
      withTrendsSubmit((req, ctx, itemId: string) => gallery.handleReplaceSubmissionCover(req, ctx, itemId)),
    ),
    wrappedReplaceSubmissionMotion: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)\/motion$/)?.[1] ?? null,
      withTrendsSubmit((req, ctx, itemId: string) => gallery.handleReplaceSubmissionMotion(req, ctx, itemId)),
    ),
    wrappedGetUploadedAsset: withErrorHandler(
      withOptionalAuth((req, ctx) => {
        const match = new URL(req.url).pathname.match(/^\/trends\/([0-9a-f-]+)\/uploads\/([^/]+)$/);
        if (!match) return Promise.resolve(notFoundResponse());
        const [, itemId, assetName] = match;
        if (!itemId || !assetName) return Promise.resolve(notFoundResponse());
        return gallery.handleGetUploadedAsset(req, ctx, itemId, assetName);
      }),
    ),
    wrappedListMySubmissions: withErrorHandler(withAuth((req, ctx) => gallery.handleListMySubmissions(req, ctx))),
    wrappedUpdateMySubmission: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)$/)?.[1] ?? null,
      withTrendsSubmit((req, ctx, itemId: string) => gallery.handleUpdateMySubmission(req, ctx, itemId)),
    ),
    wrappedGetMySubmission: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)$/)?.[1] ?? null,
      (req, ctx, itemId) => gallery.handleGetMySubmission(req, ctx, itemId),
    ),
    wrappedListMyFiles: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)\/files$/)?.[1] ?? null,
      (req, ctx, itemId) => galleryFiles.handleListMyFiles(req, ctx, itemId),
    ),
    wrappedListAdminFiles: withItemId(
      (pathname) => pathname.match(/^\/admin\/gallery\/([0-9a-f-]+)\/files$/)?.[1] ?? null,
      (req, ctx, itemId) => galleryFiles.handleListAdminFiles(req, ctx, itemId),
    ),
    wrappedWithdrawMySubmission: withItemId(
      (pathname) => pathname.match(/^\/me\/submissions\/([0-9a-f-]+)$/)?.[1] ?? null,
      (req, ctx, itemId) => gallery.handleWithdrawMySubmission(req, ctx, itemId),
    ),
    wrappedCloneGalleryItem: withItemId(
      (pathname) => pathname.match(/^\/trends\/([0-9a-f-]+)\/clone$/)?.[1] ?? null,
      (req, ctx, itemId) => gallery.handleCloneItem(req, ctx, itemId),
    ),
    wrappedCreateTrendPreviewLink: withItemId(
      (pathname) => matchRunId(pathname, "/trends/", "/preview-link"),
      handleCreatePreviewLink,
    ),

    wrappedLikeTrend: withItemId(
      (pathname) => matchRunId(pathname, "/trends/", "/like"),
      (req, ctx, itemId) => likes.handleLikeItem(req, ctx, itemId),
    ),
    wrappedUnlikeTrend: withItemId(
      (pathname) => matchRunId(pathname, "/trends/", "/like"),
      (req, ctx, itemId) => likes.handleUnlikeItem(req, ctx, itemId),
    ),
    wrappedListLikedTrends: withErrorHandler(withAuth((req, ctx) => likes.handleListLikedTrends(req, ctx))),
    wrappedDetectTrendModels: withErrorHandler(withAuth((req, ctx) => detect(req, ctx))),

    // Admin
    wrappedReorderTrendCategories: withErrorHandler(withAuth((req, ctx) => sections.handleReorderCategories(req, ctx))),
    wrappedListAllGallery: withErrorHandler(withAuth((req, ctx) => gallery.handleListAll(req, ctx))),
    wrappedAddGalleryItem: withErrorHandler(withAuth((req, ctx) => gallery.handleAddItem(req, ctx))),
    wrappedReorderGallery: withErrorHandler(withAuth((req, ctx) => gallery.handleReorder(req, ctx))),
    wrappedUpdateGalleryItem: withItemId(
      (pathname) => matchRunId(pathname, "/admin/gallery/"),
      (req, ctx, itemId) => gallery.handleUpdateItem(req, ctx, itemId),
    ),
    wrappedDeleteGalleryItem: withItemId(
      (pathname) => matchRunId(pathname, "/admin/gallery/"),
      (req, ctx, itemId) => gallery.handleDeleteItem(req, ctx, itemId),
    ),
    wrappedReviewGalleryItem: withItemId(
      (pathname) => matchRunId(pathname, "/admin/gallery/", "/review"),
      (req, ctx, itemId) => gallery.handleReviewItem(req, ctx, itemId),
    ),
    wrappedRerunGalleryCover: withItemId(
      (pathname) => pathname.match(/^\/admin\/gallery\/([0-9a-f-]+)\/cover\/rerun$/)?.[1] ?? null,
      handleGalleryCoverRerun,
    ),
  };
}
