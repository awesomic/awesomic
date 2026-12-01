import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { GalleryFilesResponse } from "@/api/gallery";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { canCopyGalleryItem, remixUnavailableReason } = await import("../copy-gallery-design-button");
const { TooltipProvider } = await import("../../ui");
const { useAuthStore } = await import("../../../stores/auth-store");
const { TrendDetailBody } = await import("../TrendDetailBody");
const { TrendFilesSection } = await import("../TrendFilesSection");
type TrendFilesState = import("../TrendFilesSection").TrendFilesState;

const COVER = "11111111-1111-4111-8111-111111111111";

/** A trend as the public API sends it (snake_case, allow-listed fields only). */
function wireTrend(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    title: "Nebulon — Cloud Infrastructure Platform",
    category: "landing-page",
    thumbnail_url: null,
    access_type: "free",
    sort_order: 0,
    created_at: "2026-10-15T00:00:00.000Z",
    cover_video_url: `/api/artifacts/gallery-covers/${COVER}/cover.mp4`,
    cover_poster_url: `/api/artifacts/gallery-covers/${COVER}/poster.jpg`,
    cover_generation: 1,
    remixable: true,
    metadata: { description: "A calm landing page for a cloud platform." },
    tags: ["fintech"],
    models: [],
    ...overrides,
  };
}

const WIRE_FILES = {
  files: [
    { path: "index.html", size: 31_744, mime: "text/html", kind: "html" },
    { path: "css/main.css", size: 38_912, mime: "text/css", kind: "style" },
  ],
  truncated: false,
  total_bytes: 70_656,
  entry_path: "index.html",
};

type Route = { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: string[];
let root: Root;
let container: HTMLElement;
const originalFetch = globalThis.fetch;
const originalGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  HTMLElement: globalThis.HTMLElement,
  Event: globalThis.Event,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  getComputedStyle: globalThis.getComputedStyle,
};

/** Another suite in this process may have defined one of these read-only, so redefine instead of assigning. */
function setGlobals(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false }),
    configurable: true,
  });
  setGlobals({
    document: dom.document,
    window: dom.window,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    // Radix Collapsible measures its content on the next frame.
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    // Radix Presence reads the animation name of the collapsible content.
    getComputedStyle: () => ({ animationName: "none", display: "block" }),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  calls = [];
  routes = {};
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://awesomic.test");
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push(key);
    const route = routes[key] ?? { status: 404, body: { error: "Not found" } };
    return new Response(JSON.stringify(route.body), {
      status: route.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  useAuthStore.setState({ user: null });
  setGlobals(originalGlobals);
});

async function renderDetail() {
  await act(async () => {
    root.render(
      <TooltipProvider>
        <MemoryRouter initialEntries={["/explore/p/project-1"]}>
          <TrendDetailBody itemId="project-1" embedded />
        </MemoryRouter>
      </TooltipProvider>,
    );
  });
  // Let the item fetch, then the files fetch, settle.
  for (let i = 0; i < 4; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return container;
}

function publicTrend(overrides: Record<string, unknown> = {}) {
  routes["GET /api/trends/project-1"] = { status: 200, body: { item: wireTrend(overrides) } };
  routes["GET /api/trends/project-1/files"] = { status: 200, body: WIRE_FILES };
}

describe("TrendDetailBody — the public sees the cover and the file list, never the page", () => {
  test("cover stage, file list and Remix, with no iframe and no preview controls", async () => {
    publicTrend();
    const page = await renderDetail();
    const stage = page.querySelector("[data-testid='explore-detail-stage']");
    expect(stage?.getAttribute("data-stage-mode")).toBe("cover");
    // 16:9 at every width, the ratio covers are uploaded and previewed at, so the cover is never cropped.
    expect(stage?.className.split(/\s+/).filter((name) => name.includes("aspect-"))).toEqual(["aspect-video"]);
    // A height cap with a full width would turn the frame wider than 16:9 and crop the cover's top and bottom.
    expect(stage?.className).not.toMatch(/max-h-/);
    expect(stage?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["lg:mx-auto", "lg:max-w-[calc(60dvh*16/9)]", "xl:max-w-full"]),
    );
    expect(page.querySelector("[data-trend-cover='video']")).not.toBeNull();
    expect(page.querySelector("iframe")).toBeNull();
    expect(page.textContent).not.toContain("Live preview");
    expect(page.querySelector("[data-trend-open-preview]")).toBeNull();
    expect(page.textContent).not.toContain("Open full screen");
    expect(page.querySelector("[data-trend-files-summary]")?.textContent).toBe(
      "2 files · 69 KB · Main page: index.html",
    );
    expect(page.querySelectorAll("[data-trend-remix]").length).toBe(2);
    expect(page.querySelector("[data-trend-sticky-bar]")?.textContent).toContain("Remix · 2 files");
    expect(page.querySelector("[data-trend-actions]")?.textContent).toContain(
      "Copies 2 files into your project; the agent edits them to your prompt.",
    );
    expect(calls).not.toContain("POST /api/trends/project-1/preview-link");
  });

  test("like sits after Remix, and the popup's phone bar seats itself on the popup's bottom padding", async () => {
    publicTrend();
    const page = await renderDetail();
    for (const row of [
      page.querySelector("[data-trend-social]"),
      page.querySelector("[data-trend-sticky-bar] > div"),
    ]) {
      const actions = Array.from(row?.children ?? []);
      expect(actions[0]?.hasAttribute("data-trend-remix")).toBe(true);
      expect(actions[1]?.getAttribute("aria-label")).toBe("Like");
      expect(actions[1]?.textContent).toBe("");
    }
    // ExploreDetailDialog owns --explore-detail-scroll-pb; the bar must offset by it, not by a copied literal.
    const bar = page.querySelector("[data-trend-sticky-bar]")?.className ?? "";
    expect(bar).toContain("bottom-[calc(-1*var(--explore-detail-scroll-pb))]");
    expect(bar).toContain("-mb-(--explore-detail-scroll-pb)");
  });

  test("a trend the server marks not remixable shows a disabled Remix", async () => {
    publicTrend({ remixable: false, access_type: "premium" });
    const page = await renderDetail();
    expect(page.querySelector("[data-trend-remix]")).toBeNull();
    expect(page.querySelectorAll("[data-trend-remix-disabled]").length).toBe(2);
    expect(remixUnavailableReason({ accessType: "premium" })).toBe("Premium — coming soon");
    expect(remixUnavailableReason({ accessType: "free" })).toBe("This project can't be remixed");
  });

  test("poster without a video, placeholder without either", async () => {
    publicTrend({ cover_video_url: null, cover_poster_url: null, cover_generation: null });
    const page = await renderDetail();
    expect(page.querySelector("[data-trend-cover='placeholder']")).not.toBeNull();
  });

  test("a failing file list keeps Remix and offers Retry", async () => {
    publicTrend();
    // The API client retries 5xx with backoff; a 4xx that is not a refusal fails at once.
    routes["GET /api/trends/project-1/files"] = { status: 400, body: { error: "boom" } };
    const page = await renderDetail();
    expect(page.querySelector("[data-trend-files]")?.textContent).toContain("Couldn't load the file list.");
    expect(page.querySelectorAll("[data-trend-remix]").length).toBe(2);
  });

  test("an item load failure shows Retry; a refusal shows not available", async () => {
    routes["GET /api/trends/project-1"] = { status: 400, body: { error: "boom" } };
    const failed = await renderDetail();
    expect(failed.querySelector("[data-testid='trend-detail-error']")?.textContent).toContain("Retry");

    await act(async () => root.unmount());
    root = createRoot(container);
    delete routes["GET /api/trends/project-1"];
    const missing = await renderDetail();
    expect(missing.textContent).toContain("This project isn't available");
  });
});

describe("TrendDetailBody — a capped file list", () => {
  test("Remix names a capped list as 500+ files", async () => {
    publicTrend();
    routes["GET /api/trends/project-1/files"] = {
      status: 200,
      body: {
        files: Array.from({ length: 500 }, (_, index) => ({
          path: `assets/${String(index).padStart(3, "0")}.png`,
          size: 10,
          mime: "image/png",
          kind: "image",
        })),
        truncated: true,
        total_bytes: 9_000,
        entry_path: "index.html",
      },
    };
    const page = await renderDetail();
    expect(page.querySelector("[data-trend-sticky-bar]")?.textContent).toContain("Remix · 500+ files");
  });
});

describe("TrendDetailBody — owners and admins", () => {
  test("an admin on a public trend gets Cover | Live preview and Open preview, starting on the cover", async () => {
    useAuthStore.setState({ user: { id: "admin-1", role: "admin" } as never });
    publicTrend();
    const page = await renderDetail();
    const stage = page.querySelector("[data-testid='explore-detail-stage']");
    expect(stage?.getAttribute("data-stage-mode")).toBe("cover");
    expect(stage?.textContent).toContain("Live preview");
    expect(page.querySelector("[data-trend-open-preview]")).not.toBeNull();
    expect(page.querySelector("iframe")).toBeNull();
  });

  test("with no ready copy to open, an admin gets no Live preview and no Open preview", async () => {
    useAuthStore.setState({ user: { id: "admin-1", role: "admin" } as never });
    publicTrend();
    routes["GET /api/trends/project-1/files"] = {
      status: 200,
      body: { files: [], truncated: false, total_bytes: 0, entry_path: null },
    };
    const page = await renderDetail();
    expect(page.querySelector("[data-testid='explore-detail-stage']")?.textContent).not.toContain("Live preview");
    expect(page.querySelector("[data-trend-open-preview]")).toBeNull();
  });

  test("a pending submission with no active copy still lists files for its owner", async () => {
    useAuthStore.setState({ user: { id: "owner-1", role: "user" } as never });
    routes["GET /api/me/submissions/project-1"] = {
      status: 200,
      body: { item: wireTrend({ status: "pending", is_published: false, remixable: false, active_publish_id: null }) },
    };
    routes["GET /api/me/submissions/project-1/files"] = { status: 200, body: WIRE_FILES };
    const page = await renderDetail();
    expect(calls).toContain("GET /api/me/submissions/project-1/files");
    expect(page.querySelector("[data-trend-files-summary]")?.textContent).toContain("2 files");
    expect(page.querySelector("[data-trend-open-preview]")).not.toBeNull();
  });

  test("the owner of an unpublished submission sees its status and the preview, but no Remix", async () => {
    useAuthStore.setState({ user: { id: "owner-1", role: "user" } as never });
    routes["GET /api/me/submissions/project-1"] = {
      status: 200,
      body: {
        item: wireTrend({
          status: "pending",
          is_published: false,
          remixable: false,
          active_publish_id: "22222222-2222-4222-8222-222222222222",
        }),
      },
    };
    routes["GET /api/me/submissions/project-1/files"] = { status: 200, body: WIRE_FILES };
    const page = await renderDetail();
    expect(page.querySelector("[data-trend-panel]")?.textContent).toContain("Pending");
    expect(page.querySelector("[data-trend-remix]")).toBeNull();
    expect(page.querySelector("[data-trend-sticky-bar]")).toBeNull();
    expect(page.querySelector("[data-trend-open-preview]")).not.toBeNull();
    expect(calls).toContain("GET /api/me/submissions/project-1/files");
  });

  test("a managed row's source and bundle URLs never reach the page", async () => {
    useAuthStore.setState({ user: { id: "owner-1", role: "user" } as never });
    routes["GET /api/me/submissions/project-1"] = {
      status: 200,
      body: {
        item: wireTrend({
          status: "approved",
          is_published: true,
          frozen_preview_url: "/artifacts/gallery/project-1/bundles/abc/content/index.html",
          submitted_url: "https://studio.example/share/agent/s1/preview",
          run_id: "run-1",
        }),
      },
    };
    const page = await renderDetail();
    expect(page.innerHTML).not.toContain("/artifacts/gallery/");
    expect(page.innerHTML).not.toContain("/share/agent/");
    expect(page.innerHTML).not.toContain("run-1");
    expect(page.querySelector("iframe")).toBeNull();
  });
});

describe("TrendDetailBody — report, block and no publication date", () => {
  const AUTHOR = {
    id: "creator-1",
    display_name: "Ada",
    handle: "ada",
    avatar_url: null,
    profile_url: "/u/ada",
  };
  const NATIVE_SHELL = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };

  afterEach(() => {
    // linkedom's window falls back to the global object, so the handshake may land on either.
    delete (globalThis as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  });

  function signIn(id: string) {
    useAuthStore.setState({ user: { id, role: "user" } as never });
  }

  const reportButtons = (page: HTMLElement) => page.querySelectorAll('[data-trend-panel] [aria-label="Report"]');
  const moreActions = (page: HTMLElement) => page.querySelectorAll('[data-trend-panel] [aria-label="More actions"]');

  test("shows no publication date for any trend", async () => {
    publicTrend({ author: AUTHOR });
    const page = await renderDetail();
    expect(page.querySelector("time")).toBeNull();
    expect(page.textContent).not.toContain("2026");
  });

  test("a signed-in viewer can report another creator's trend beside its title", async () => {
    signIn("viewer-1");
    publicTrend({ author: AUTHOR });
    const page = await renderDetail();
    expect(reportButtons(page).length).toBe(1);
    expect(
      page.querySelector("[data-trend-panel] h1")?.parentElement?.querySelector('[aria-label="Report"]'),
    ).not.toBeNull();
  });

  test("in the iOS app the title carries the Report and Block creator menu", async () => {
    Object.assign(globalThis, { __AWESOMIC_SHELL__: NATIVE_SHELL });
    signIn("viewer-1");
    publicTrend({ author: AUTHOR });
    const page = await renderDetail();
    expect(moreActions(page).length).toBe(1);
    expect(reportButtons(page).length).toBe(0);
  });

  test("an Awesomic trend with no creator offers Report but never Block, even in the iOS app", async () => {
    Object.assign(globalThis, { __AWESOMIC_SHELL__: NATIVE_SHELL });
    signIn("viewer-1");
    publicTrend();
    const page = await renderDetail();
    expect(moreActions(page).length).toBe(0);
    expect(reportButtons(page).length).toBe(1);
  });

  test("the viewer's own trend offers neither Report nor Block", async () => {
    Object.assign(globalThis, { __AWESOMIC_SHELL__: NATIVE_SHELL });
    signIn("creator-1");
    publicTrend({ author: AUTHOR, submitted_by_viewer: true });
    const page = await renderDetail();
    expect(moreActions(page).length).toBe(0);
    expect(reportButtons(page).length).toBe(0);
  });

  test("a signed-out visitor sees no report control", async () => {
    publicTrend({ author: AUTHOR });
    const page = await renderDetail();
    expect(reportButtons(page).length).toBe(0);
    expect(moreActions(page).length).toBe(0);
  });
});

describe("canCopyGalleryItem", () => {
  test("follows the server's remixable flag only", () => {
    expect(canCopyGalleryItem({ remixable: true })).toBe(true);
    expect(canCopyGalleryItem({ remixable: false })).toBe(false);
    expect(canCopyGalleryItem({})).toBe(false);
  });
});

function renderFiles(state: TrendFilesState) {
  return parseHTML(
    `<!doctype html><html><body>${renderToString(<TrendFilesSection state={state} onRetry={() => undefined} />)}</body></html>`,
  ).document;
}

const RESPONSE: GalleryFilesResponse = {
  files: [
    { path: "index.html", size: 31 * 1024, mime: "text/html", kind: "html" },
    { path: "css/main.css", size: 38 * 1024, mime: "text/css", kind: "style" },
    { path: "css/reset.css", size: 3 * 1024, mime: "text/css", kind: "style" },
    { path: "fonts/inter.woff2", size: 90 * 1024, mime: "font/woff2", kind: "font" },
    ...Array.from({ length: 9 }, (_, i) => ({
      path: `assets/img-${i}.png`,
      size: 100 * 1024,
      mime: "image/png",
      kind: "image" as const,
    })),
  ],
  truncated: false,
  totalBytes: null,
  entryPath: "index.html",
};

describe("TrendFilesSection", () => {
  test("lists names, kinds and sizes with a summary line and the main page marked", () => {
    const document = renderFiles({ status: "ready", response: RESPONSE });
    expect(document.querySelector("[data-trend-files-summary]")?.textContent).toBe(
      "13 files · 1 MB · Main page: index.html",
    );
    const entry = document.querySelector("[data-trend-file='index.html']");
    expect(entry?.getAttribute("data-kind")).toBe("html");
    expect(entry?.textContent).toContain("Main page");
    expect(entry?.textContent).toContain("31 KB");
    expect(document.querySelector("[data-trend-file='css/main.css']")?.textContent).toContain("CSS");
    expect(document.querySelector("[data-trend-file='fonts/inter.woff2']")?.getAttribute("data-kind")).toBe("font");
    expect(document.querySelector("[data-trend-folder='css']")?.textContent).toContain("2 files");
    expect(document.querySelector("[data-trend-folder='css']")?.textContent).toContain("41 KB");
    expect(document.body.textContent).toContain("Remix copies these files into your own project.");
  });

  test("rows are inert: no links, no downloads", () => {
    const document = renderFiles({ status: "ready", response: RESPONSE });
    expect(document.querySelectorAll("[data-trend-files] a").length).toBe(0);
    expect(document.querySelector("[data-trend-file='index.html'] button")).toBeNull();
  });

  test("a folder with more than eight files starts collapsed; a small one starts open", () => {
    const document = renderFiles({ status: "ready", response: RESPONSE });
    expect(document.querySelector("[data-trend-folder='assets'] [data-state]")?.getAttribute("data-state")).toBe(
      "closed",
    );
    expect(document.querySelector("[data-trend-folder='assets']")?.textContent).toContain("9 files");
    expect(document.querySelector("[data-trend-folder='css'] [data-state]")?.getAttribute("data-state")).toBe("open");
  });

  test("a capped list says so", () => {
    const document = renderFiles({
      status: "ready",
      response: { ...RESPONSE, truncated: true, totalBytes: 5_000_000 },
    });
    expect(document.querySelector("[data-trend-files-summary]")?.textContent).toBe(
      "13+ files · 4.8 MB+ · Main page: index.html",
    );
    expect(document.querySelector("[data-trend-files-truncated]")).not.toBeNull();
  });

  test("loading, error, empty and unavailable states", () => {
    expect(renderFiles({ status: "loading" }).querySelector("[data-trend-files-loading]")).not.toBeNull();
    const error = renderFiles({ status: "error" });
    expect(error.body.textContent).toContain("Couldn't load the file list.");
    expect(error.body.textContent).toContain("Retry");
    for (const state of [
      { status: "unavailable" } as const,
      { status: "ready", response: { ...RESPONSE, files: [] } } as const,
    ]) {
      const document = renderFiles(state);
      expect(document.body.textContent).toContain("File list isn't available for this project.");
      expect(document.body.textContent).not.toContain("Remix copies these files");
    }
  });
});
