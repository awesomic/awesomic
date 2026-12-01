import { describe, expect, it } from "bun:test";
import type { ProjectSite, SitePage, SitePublishFailureReason } from "../../api/sites";
import {
  FAILURE_CAUSE,
  FAILURE_NEXT_STEP,
  hasSiteUnpublishedChanges,
  resolveSitePublishState,
  SITE_PUBLISH_COPY,
  sitePublishFailureMessage,
  siteStatusBadge,
} from "../project-sites-publish-state";

const BASE_SITE: ProjectSite = {
  id: "site-1",
  projectId: "project-1",
  name: "Main website",
  slug: "main-website",
  status: "published",
  previewUrl: "https://main-website.studio.example.test",
  publishedUrl: "https://main-website.studio.example.test",
  primaryDomain: "main-website.studio.example.test",
  defaultHostname: "main-website.studio.example.test",
  pageCount: 1,
  domainCount: 1,
  currentUserCanPublish: true,
  createdAt: "2026-06-25T15:00:00.000Z",
  updatedAt: "2026-06-25T15:11:00.000Z",
  lastPublishedAt: "2026-06-25T15:11:00.000Z",
  lastPublishFailure: null,
};

const BASE_PAGE: SitePage = {
  id: "page-1",
  siteId: "site-1",
  title: "Home",
  slug: "index",
  path: "/",
  status: "ready",
  sourceRunId: null,
  sourcePhase: null,
  htmlStoragePath: "teams/team/projects/project/files/home/v1.html",
  updatedAt: "2026-06-25T15:10:59.000Z",
  publishedAt: null,
};

describe("project site publish state", () => {
  it("shows Publish for sites that are not published", () => {
    const state = resolveSitePublishState({ ...BASE_SITE, status: "draft", lastPublishedAt: null }, []);

    expect(state.showPublishButton).toBe(true);
    expect(state.message).toBe(SITE_PUBLISH_COPY.neverPublished);
  });

  it("hides Publish when a published site has no newer site or page changes", () => {
    const state = resolveSitePublishState(BASE_SITE, [BASE_PAGE]);

    expect(state.showPublishButton).toBe(false);
    expect(state.message).toBe(SITE_PUBLISH_COPY.current);
  });

  it("shows Publish when the site row is newer than the last publish", () => {
    const state = resolveSitePublishState(
      {
        ...BASE_SITE,
        updatedAt: "2026-06-28T22:56:00.000Z",
      },
      [BASE_PAGE],
    );

    expect(state.showPublishButton).toBe(true);
    expect(state.message).toBe(SITE_PUBLISH_COPY.unpublishedChanges);
  });

  it("shows Publish when a loaded page is newer than the last publish", () => {
    const page = {
      ...BASE_PAGE,
      updatedAt: "2026-06-28T22:56:00.000Z",
    };

    expect(hasSiteUnpublishedChanges(BASE_SITE, [page])).toBe(true);
    expect(resolveSitePublishState(BASE_SITE, [page]).showPublishButton).toBe(true);
  });

  it("does not treat a page touched before the latest publish as unpublished changes", () => {
    const state = resolveSitePublishState(
      {
        ...BASE_SITE,
        updatedAt: "2026-06-28T22:56:00.000Z",
        lastPublishedAt: "2026-06-28T22:56:01.000Z",
      },
      [
        {
          ...BASE_PAGE,
          updatedAt: "2026-06-28T22:56:00.000Z",
        },
      ],
    );

    expect(state.showPublishButton).toBe(false);
  });
});

describe("a failed latest publish attempt", () => {
  it("distinguishes a site still serving its previous version", () => {
    const message = sitePublishFailureMessage("ambiguous_assets", 3, true);

    expect(message).toContain("Your last published version is still live.");
    expect(message).toContain("3 files");
    expect(message).toContain("distinct path");
  });

  it("distinguishes a site that never published", () => {
    const message = sitePublishFailureMessage("unknown", null, false);

    expect(message).toContain("Nothing has been published to this link yet.");
    expect(message).toContain("contact support");
  });

  it("says one file, not 1 files", () => {
    expect(sitePublishFailureMessage("ambiguous_assets", 1, true)).toContain("(1 file)");
  });

  it("omits the count when the failure named no assets", () => {
    expect(sitePublishFailureMessage("infrastructure", null, true)).not.toContain("(");
  });

  it("replaces the healthy copy so a failure is never hidden behind 'Ready to share.'", () => {
    const state = resolveSitePublishState(
      { ...BASE_SITE, lastPublishFailure: { reason: "ambiguous_assets", assetCount: 2 } },
      [],
    );

    expect(state.message).not.toBe(SITE_PUBLISH_COPY.current);
    expect(state.message).toContain("same published path");
    // Retrying after a fix is the way out, so the button must stay.
    expect(state.showPublishButton).toBe(true);
  });

  it("keeps the healthy copy when the latest attempt did not fail", () => {
    expect(resolveSitePublishState(BASE_SITE, []).message).toBe(SITE_PUBLISH_COPY.current);
  });

  it("has a cause and a next step for exactly the same set of reasons", () => {
    // The two maps are separate objects; a reason added to one and forgotten in
    // the other would render half a sentence.
    expect(Object.keys(FAILURE_CAUSE).sort()).toEqual(Object.keys(FAILURE_NEXT_STEP).sort());
  });

  it("names an action for every reason the server can send", () => {
    // Derived from the copy map itself, not hand-listed: a hand-written list
    // cannot see a reason nobody added copy for, which is the failure mode this
    // test exists to catch.
    const reasons = Object.keys(FAILURE_CAUSE) as SitePublishFailureReason[];
    expect(reasons.length).toBeGreaterThan(0);

    for (const reason of reasons) {
      const message = sitePublishFailureMessage(reason, null, false);
      expect(message.length).toBeGreaterThan(40);
      expect(message).toMatch(/\.$/);
    }
  });
});

describe("siteStatusBadge", () => {
  it("does not read 'live' when the latest attempt failed over a live version", () => {
    // The exact production shape this PR exists for: `sites.status` stays
    // 'published' because an older publish is still serving, so a badge that
    // reads status alone contradicts the failure copy right beside it.
    expect(siteStatusBadge("published", true)).toEqual({ variant: "destructive", label: "update failed" });
  });

  it("says publish failed when nothing was ever live", () => {
    expect(siteStatusBadge("publish_failed", true)).toEqual({ variant: "destructive", label: "publish failed" });
  });

  it("keeps the healthy badge when the latest attempt succeeded", () => {
    expect(siteStatusBadge("published", false)).toEqual({ variant: "success", label: "live" });
    expect(siteStatusBadge("published")).toEqual({ variant: "success", label: "live" });
  });

  it("passes other statuses through", () => {
    expect(siteStatusBadge("draft")).toEqual({ variant: "secondary", label: "draft" });
  });
});
