import type { ProjectSite, SitePage, SitePublishFailureReason, SiteStatus } from "@/api/sites";

export const SITE_PUBLISH_COPY = {
  unpublishedChanges: "You have unpublished changes. Publish to update the live website.",
  current: "Ready to share.",
  neverPublished: "A studio link is reserved. Publish to make it live.",
} as const;

/**
 * What the last failed publish attempt means, and what the owner can do next.
 *
 * Every line names an action, because the alternative was silence: a failed
 * attempt left the reason in `site_publishes.error` and showed the owner
 * nothing. One production site retried the same failing publish 33 times over
 * two weeks.
 *
 * Three reasons the server used to send are gone with their producers, so there
 * is no copy for them; `unknown` covers them and anything new.
 *
 * No file names here. The server sends a code and a count, never the raw
 * message, which carries the customer's own file names.
 */
export const FAILURE_CAUSE: Record<SitePublishFailureReason, string> = {
  ambiguous_assets: "two project files claim the same published path",
  infrastructure: "of a temporary problem on our side",
  unknown: "of an unexpected error",
};

export const FAILURE_NEXT_STEP: Record<SitePublishFailureReason, string> = {
  ambiguous_assets: "Ask the agent to give each file a distinct path, then publish again.",
  infrastructure: "Try publishing again in a few minutes.",
  unknown: "Try publishing again; if it keeps failing, contact support.",
};

/**
 * Copy for a site whose latest publish attempt failed.
 *
 * The two cases are deliberately distinct, because the stakes differ: a site
 * that was already live still serves its previous version, while one that never
 * published has nothing at that link. Production had 64 sites with a failed
 * latest attempt and only 29 in `publish_failed` status — the other 35 were
 * still live on an older version and said nothing about the failure.
 */
export function sitePublishFailureMessage(
  reason: SitePublishFailureReason,
  assetCount: number | null,
  hasLiveVersion: boolean,
): string {
  const cause = FAILURE_CAUSE[reason];
  const scope =
    assetCount !== null && assetCount > 0 ? `${cause} (${assetCount} ${assetCount === 1 ? "file" : "files"})` : cause;
  const standing = hasLiveVersion
    ? "Your last published version is still live."
    : "Nothing has been published to this link yet.";
  return `The most recent publish didn't go through because ${scope}. ${standing} ${FAILURE_NEXT_STEP[reason]}`;
}

function isAfter(value: string, baseline: string): boolean {
  return Date.parse(value) > Date.parse(baseline);
}

export function hasSiteUnpublishedChanges(site: ProjectSite, pages: SitePage[]): boolean {
  if (site.status !== "published" || site.lastPublishedAt === null) return false;
  const lastPublishedAt = site.lastPublishedAt;
  if (isAfter(site.updatedAt, lastPublishedAt)) return true;
  return pages.some((page) => page.status !== "archived" && isAfter(page.updatedAt, lastPublishedAt));
}

export function resolveSitePublishState(
  site: ProjectSite,
  pages: SitePage[],
): { showPublishButton: boolean; message: string } {
  const hasUnpublishedChanges = hasSiteUnpublishedChanges(site, pages);
  const failure = site.lastPublishFailure;
  // A failure outranks the other copy: "Ready to share." over a site whose last
  // publish failed is the exact silence this exists to remove. The publish
  // button stays available, because retrying after a fix is the way out.
  if (failure) {
    return {
      showPublishButton: true,
      message: sitePublishFailureMessage(failure.reason, failure.assetCount, site.lastPublishedAt !== null),
    };
  }
  return {
    showPublishButton: site.status !== "published" || hasUnpublishedChanges,
    message: hasUnpublishedChanges
      ? SITE_PUBLISH_COPY.unpublishedChanges
      : site.status === "published"
        ? SITE_PUBLISH_COPY.current
        : SITE_PUBLISH_COPY.neverPublished,
  };
}

/**
 * The badge beside "Live link".
 *
 * Extracted from `ProjectSitesPage` (1,120 lines) rather than grown there, and
 * so that the failed-attempt case below is covered by a test.
 */
export function siteStatusBadge(
  status: SiteStatus,
  latestAttemptFailed = false,
): { variant: "success" | "secondary" | "destructive"; label: string } {
  // A site whose newest attempt failed but whose previous version is still
  // serving keeps `status = 'published'`, because `sites.status` only flips to
  // `publish_failed` when there is no active publish to fall back on. Reading
  // status alone therefore labels it a plain "live" while the copy underneath
  // explains a failure — production had 35 sites in exactly that state.
  if (latestAttemptFailed) {
    return { variant: "destructive", label: status === "published" ? "update failed" : "publish failed" };
  }
  if (status === "published") return { variant: "success", label: "live" };
  if (status === "publish_failed") return { variant: "destructive", label: "publish failed" };
  return { variant: "secondary", label: status };
}
