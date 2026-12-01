import { describe, expect, test } from "bun:test";
import { buildViewerPreviewFetchInit } from "../../lib/agent-preview-assets";
import {
  buildCredentialFreePublicPreviewUrl,
  probePublicPreviewNeighbors,
  publicPreviewNeighborsForPaths,
} from "../../lib/public-agent-preview-navigation";

describe("PublicAgentPreviewPage manifest-authoritative navigation", () => {
  test("builds a credential-free root URL for parent-authenticated team and private previews", () => {
    const url = new URL(
      buildCredentialFreePublicPreviewUrl("00000000-0000-4000-8000-0000000000aa", "slides/one/index.html"),
    );
    expect(url.searchParams.has("access_token")).toBe(false);
  });

  test("uses the current viewer bearer and cookie policy for root and nested parent fetches", () => {
    const controller = new AbortController();
    const init = buildViewerPreviewFetchInit("team-viewer-token", controller.signal);
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer team-viewer-token");
    expect(init.signal).toBe(controller.signal);
  });

  test.each([
    ["root", "slides/slide-10/index.html", "slides/slide-12/index.html"],
    ["nested", "decks/q3/slides/slide-10/index.html", "decks/q3/slides/slide-12/index.html"],
  ])("does not navigate past slide 11 in a public %s bundle with a stale physical slide 12", async (_label, previousPath, nextPath) => {
    const requestedPaths: string[] = [];
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      requestedPaths.push(decodeURIComponent(url.pathname));
      expect(url.searchParams.has("access_token")).toBe(false);
      expect(new Headers(init?.headers).get("Range")).toBe("bytes=0-0");
      return new Response(null, { status: url.pathname.includes("slide-12") ? 404 : 206 });
    };

    const availability = await probePublicPreviewNeighbors(
      "00000000-0000-4000-8000-0000000000aa",
      previousPath,
      nextPath,
      new AbortController().signal,
      fetcher,
    );

    expect(availability).toEqual({ previous: true, next: false });
    expect(requestedPaths).toEqual([
      `/api/agent/sessions/00000000-0000-4000-8000-0000000000aa/files/${previousPath}`,
      `/api/agent/sessions/00000000-0000-4000-8000-0000000000aa/files/${nextPath}`,
    ]);
  });

  test("does not reuse slide 10 neighbor availability after navigating to slide 11", () => {
    const sessionId = "00000000-0000-4000-8000-0000000000aa";
    const slide10Snapshot = {
      sessionId,
      previousPath: "slides/slide-09/index.html",
      nextPath: "slides/slide-11/index.html",
      previous: true,
      next: true,
    };

    expect(
      publicPreviewNeighborsForPaths(
        slide10Snapshot,
        sessionId,
        "slides/slide-10/index.html",
        "slides/slide-12/index.html",
      ),
    ).toEqual({ previous: false, next: false });
    expect(
      publicPreviewNeighborsForPaths(
        slide10Snapshot,
        sessionId,
        slide10Snapshot.previousPath,
        slide10Snapshot.nextPath,
      ),
    ).toEqual({ previous: true, next: true });
    expect(
      publicPreviewNeighborsForPaths(
        slide10Snapshot,
        "00000000-0000-4000-8000-0000000000bb",
        slide10Snapshot.previousPath,
        slide10Snapshot.nextPath,
      ),
    ).toEqual({ previous: false, next: false });
  });
});
