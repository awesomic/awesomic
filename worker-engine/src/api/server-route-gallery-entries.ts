import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/**
 * The Trends routes: public reads, the submitter's own submissions, likes,
 * Remix (clone) and the owner/admin preview link. Handlers come from
 * `routes/gallery-wiring.ts` through the shared scope; the admin
 * `/admin/gallery*` rows stay with the other admin routes.
 *
 * Item routes take `:itemId(uuid)`: a trend id is a uuid column, so any other segment
 * (`/trends/detect`, a typo) is the router's 404 instead of a Postgres error. Keep
 * `trends.get` after the specific GETs under `/trends/` all the same.
 */
export function buildGalleryRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const {
    notFoundResponse,
    wrappedListPublished,
    wrappedListTrendSections,
    wrappedListSimilarTrends,
    wrappedLikeTrend,
    wrappedUnlikeTrend,
    wrappedDetectTrendModels,
    wrappedListLikedTrends,
    wrappedListMySubmissions,
    wrappedGetMySubmission,
    wrappedListMyFiles,
    wrappedUpdateMySubmission,
    wrappedWithdrawMySubmission,
    wrappedGetUploadedAsset,
    wrappedListPublishedFiles,
    wrappedGetPublished,
    wrappedSubmitGeneration,
    wrappedUploadAsset,
    wrappedReplaceUploadedAsset,
    wrappedReplaceSubmissionCover,
    wrappedReplaceSubmissionMotion,
    wrappedCloneGalleryItem,
    wrappedCreateTrendPreviewLink,
  } = scope;
  return [
    { id: "trends.list", method: "GET", path: "/trends", access: "optional-auth", handler: wrappedListPublished },
    // Registered before the greedy `trends.get` matcher below.
    {
      id: "trends.sections",
      method: "GET",
      path: "/trends/sections",
      access: "optional-auth",
      handler: wrappedListTrendSections,
    },
    {
      id: "trends.similar",
      method: "GET",
      path: "/trends/:itemId(uuid)/similar",
      access: "optional-auth",
      handler: wrappedListSimilarTrends,
    },
    {
      id: "trends.like",
      method: "POST",
      path: "/trends/:itemId(uuid)/like",
      access: "auth",
      handler: wrappedLikeTrend,
    },
    {
      id: "trends.unlike",
      method: "DELETE",
      path: "/trends/:itemId(uuid)/like",
      access: "auth",
      handler: wrappedUnlikeTrend,
    },
    { id: "trends.detect", method: "POST", path: "/trends/detect", access: "auth", handler: wrappedDetectTrendModels },
    { id: "me.liked-trends", method: "GET", path: "/me/liked-trends", access: "auth", handler: wrappedListLikedTrends },
    {
      id: "submissions.list",
      method: "GET",
      path: "/me/submissions",
      access: "auth",
      handler: wrappedListMySubmissions,
    },
    {
      id: "submissions.get",
      method: "GET",
      path: "/me/submissions/:id(segment)",
      access: "auth",
      handler: wrappedGetMySubmission,
    },
    {
      id: "submissions.files",
      method: "GET",
      path: "/me/submissions/:id(segment)/files",
      access: "auth",
      handler: wrappedListMyFiles,
    },
    {
      id: "submissions.update",
      method: "PATCH",
      path: "/me/submissions/:id(segment)",
      access: "auth",
      handler: wrappedUpdateMySubmission,
    },
    {
      id: "submissions.withdraw",
      method: "DELETE",
      path: "/me/submissions/:id(segment)",
      access: "auth",
      handler: wrappedWithdrawMySubmission,
    },
    {
      id: "trends.submit-public-404",
      method: "GET",
      path: "/trends/submit",
      access: "public",
      handler: (req) => notFoundResponse(req.method, new URL(req.url).pathname),
    },
    {
      id: "trends.uploaded-asset",
      method: "GET",
      path: "/trends/:itemId(uuid)/uploads/:asset(segment)",
      access: "public",
      handler: wrappedGetUploadedAsset,
    },
    {
      id: "trends.uploaded-asset-head",
      method: "HEAD",
      path: "/trends/:itemId(uuid)/uploads/:asset(segment)",
      access: "public",
      handler: wrappedGetUploadedAsset,
    },
    {
      id: "trends.files",
      method: "GET",
      path: "/trends/:itemId(uuid)/files",
      access: "public",
      handler: wrappedListPublishedFiles,
    },
    {
      id: "trends.get",
      method: "GET",
      // A trend id is a uuid column. `GET /trends/detect` (POST-only) used to fall in here and
      // reach Postgres as an id, which answered a 500; the router now answers 404 for any non-uuid.
      path: "/trends/:itemId(uuid)",
      access: "optional-auth",
      handler: wrappedGetPublished,
    },
    {
      // Any other GET under `/trends/` (`/trends/detect`, a typo) is a public 404. Without this row
      // nothing matches, and a server that requires auth answers an anonymous visitor 401 instead.
      id: "trends.get-not-found",
      method: "GET",
      access: "public",
      when: ({ pathname }) => pathname.startsWith("/trends/"),
      handler: (req) => notFoundResponse(req.method, new URL(req.url).pathname),
    },
    {
      // Same for a HEAD of an uploaded asset under a non-uuid id: it was a public 404 before the
      // uuid constraint, so it stays one instead of an anonymous 401.
      id: "trends.uploaded-asset-head-not-found",
      method: "HEAD",
      access: "public",
      when: ({ pathname }) => /^\/trends\/[^/]+\/uploads\/[^/]+$/.test(pathname),
      handler: (req) => notFoundResponse(req.method, new URL(req.url).pathname),
    },
    { id: "trends.submit", method: "POST", path: "/trends/submit", access: "auth", handler: wrappedSubmitGeneration },
    { id: "trends.upload", method: "POST", path: "/trends/upload", access: "auth", handler: wrappedUploadAsset },
    {
      id: "submissions.upload-replace",
      method: "PUT",
      path: "/me/submissions/:id(segment)/upload",
      access: "auth",
      handler: wrappedReplaceUploadedAsset,
    },
    {
      id: "submissions.cover-replace",
      method: "PUT",
      path: "/me/submissions/:id(segment)/cover",
      access: "auth",
      handler: wrappedReplaceSubmissionCover,
    },
    {
      id: "submissions.motion-replace",
      method: "PUT",
      path: "/me/submissions/:id(segment)/motion",
      access: "auth",
      handler: wrappedReplaceSubmissionMotion,
    },
    {
      id: "trends.clone",
      method: "POST",
      access: "auth",
      when: ({ pathname }) => pathname.startsWith("/trends/") && pathname.endsWith("/clone"),
      handler: wrappedCloneGalleryItem,
    },
    {
      id: "trends.preview-link",
      method: "POST",
      path: "/trends/:itemId(segment)/preview-link",
      access: "auth",
      handler: wrappedCreateTrendPreviewLink,
    },
  ];
}
