import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import {
  APP_BUILD_META_NAME,
  APP_UPDATE_CHECK_PARAM,
  APP_UPDATE_NAVIGATION_PARAM,
  buildAppUpdateCheckUrl,
  buildAppUpdateNavigationUrl,
  checkForAppUpdate,
  createAppUpdateChecker,
  createAppUpdateSafetyRegistry,
  parseReloadAttempt,
  readAppBuildId,
  readAppUpdateNavigationTarget,
  removeCompletedAppUpdateNavigationParam,
  serializeReloadAttempt,
  shouldSuppressReloadAttempt,
} from "../app-update";

function appHtml(buildId?: string): string {
  const meta = buildId === undefined ? "" : `<meta name="${APP_BUILD_META_NAME}" content="${buildId}">`;
  return `<!doctype html><html><head>${meta}</head><body></body></html>`;
}

const parseHtml = (html: string): Document => parseHTML(html).document as unknown as Document;

describe("app update detection", () => {
  it("reads only a non-empty build id", () => {
    expect(readAppBuildId(parseHtml(appHtml(" build-v2 ")))).toBe("build-v2");
    expect(readAppBuildId(parseHtml(appHtml("  ")))).toBeNull();
    expect(readAppBuildId(parseHtml(appHtml()))).toBeNull();
  });

  it("checks the activated index without using the current SPA path", () => {
    const url = new URL(buildAppUpdateCheckUrl("https://studio.example.test/new?draft=1", "nonce-1"));
    expect(url.pathname).toBe("/index.html");
    expect(url.searchParams.get(APP_UPDATE_CHECK_PARAM)).toBe("nonce-1");
  });

  it("keeps a failed target marker and cleans it only after that build loads", () => {
    const updated = buildAppUpdateNavigationUrl("https://studio.example.test/new?draft=1#prompt", "build-v2");
    const url = new URL(updated);
    expect(url.pathname).toBe("/new");
    expect(url.searchParams.get("draft")).toBe("1");
    expect(url.searchParams.get(APP_UPDATE_NAVIGATION_PARAM)).toBe("build-v2");
    expect(url.hash).toBe("#prompt");
    expect(readAppUpdateNavigationTarget(updated)).toBe("build-v2");
    expect(removeCompletedAppUpdateNavigationParam(updated, "build-v1")).toBeNull();
    expect(removeCompletedAppUpdateNavigationParam(updated, "build-v2")).toBe("/new?draft=1#prompt");
    expect(removeCompletedAppUpdateNavigationParam("https://studio.example.test/new?draft=1", "build-v2")).toBeNull();
  });

  it("returns a newer build and requests uncached same-origin HTML", async () => {
    let request: { url: string; init?: RequestInit } | null = null;
    const latest = await checkForAppUpdate({
      currentBuildId: "build-v1",
      pageUrl: "https://studio.example.test/new",
      nonce: "test",
      parseHtml,
      fetchImpl: (async (url, init) => {
        request = { url: String(url), init };
        return new Response(appHtml("build-v2"), { status: 200 });
      }) as typeof fetch,
    });

    expect(latest).toBe("build-v2");
    expect(request?.url).toBe(`https://studio.example.test/index.html?${APP_UPDATE_CHECK_PARAM}=test`);
    expect(request?.init).toMatchObject({ cache: "no-store", credentials: "same-origin" });
  });

  it("does not update for the same, missing, malformed, offline, or failed build response", async () => {
    for (const response of [
      new Response(appHtml("build-v1"), { status: 200 }),
      new Response(appHtml(), { status: 200 }),
      new Response("bad gateway", { status: 502 }),
    ]) {
      expect(
        await checkForAppUpdate({
          currentBuildId: "build-v1",
          pageUrl: "https://studio.example.test/new",
          parseHtml,
          fetchImpl: (async () => response) as typeof fetch,
        }),
      ).toBeNull();
    }
    expect(
      await checkForAppUpdate({
        currentBuildId: "build-v1",
        pageUrl: "https://studio.example.test/new",
        parseHtml,
        fetchImpl: (async () => {
          throw new TypeError("offline");
        }) as typeof fetch,
      }),
    ).toBeNull();
  });

  it("coalesces concurrent lifecycle checks into one request", async () => {
    let requestCount = 0;
    let resolveResponse: ((response: Response) => void) | null = null;
    const checker = createAppUpdateChecker({
      currentBuildId: "build-v1",
      pageUrl: "https://studio.example.test/new",
      parseHtml,
      fetchImpl: (async () => {
        requestCount += 1;
        return await new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        });
      }) as typeof fetch,
    });

    const first = checker.check();
    const second = checker.check();
    expect(requestCount).toBe(1);
    resolveResponse?.(new Response(appHtml("build-v2"), { status: 200 }));
    expect(await first).toBe("build-v2");
    expect(await second).toBe("build-v2");
  });
});

describe("app update reload safety", () => {
  it("allows auto reload only inside a safe scope with no blockers", () => {
    const registry = createAppUpdateSafetyRegistry();
    let notifications = 0;
    const unsubscribe = registry.subscribe(() => {
      notifications += 1;
    });
    expect(registry.canAutoReload()).toBe(false);
    const leaveScope = registry.registerSafeScope();
    expect(registry.canAutoReload()).toBe(true);
    const removeBlocker = registry.registerBlocker();
    expect(registry.canAutoReload()).toBe(false);
    removeBlocker();
    expect(registry.canAutoReload()).toBe(true);
    leaveScope();
    expect(registry.canAutoReload()).toBe(false);
    unsubscribe();
    expect(notifications).toBe(4);
  });

  it("suppresses only a recent reload attempt for the same target build", () => {
    const raw = serializeReloadAttempt("build-v2", 1_000);
    expect(parseReloadAttempt(raw)).toEqual({ buildId: "build-v2", attemptedAt: 1_000 });
    expect(shouldSuppressReloadAttempt(raw, "build-v2", 30_000, 60_000)).toBe(true);
    expect(shouldSuppressReloadAttempt(raw, "build-v3", 30_000, 60_000)).toBe(false);
    expect(shouldSuppressReloadAttempt(raw, "build-v2", 61_001, 60_000)).toBe(false);
    expect(parseReloadAttempt("not-json")).toBeNull();
  });
});
