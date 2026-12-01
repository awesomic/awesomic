// Runs in its own process in the per-file UI sweep because mock.module is
// process-global and must not pollute another UI test file.
import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  buildPreparedPreviewDocumentCacheKey,
  buildPreparedPreviewDocumentIdentity,
  PREPARED_PREVIEW_CACHE_MAX_ENTRIES,
  PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES,
  PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS,
  PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES,
  PREPARED_PREVIEW_LOAD_TIMEOUT_MS,
  PreparedPreviewDocumentCache,
  PreparedPreviewDocumentCapacityError,
  PreparedPreviewDocumentLoadTimeoutError,
} from "../../../../lib/prepared-preview-document-cache";

const originalFetch = globalThis.fetch;
let previewRefreshKey = 0;
const initialDom = parseHTML("<!doctype html><html><body></body></html>");
Object.defineProperty(initialDom.window, "location", { value: new URL("https://studio.test") });
Object.assign(globalThis, {
  document: initialDom.document,
  window: initialDom.window,
  DOMParser: initialDom.window.DOMParser,
  HTMLElement: initialDom.window.HTMLElement,
  HTMLIFrameElement: initialDom.window.HTMLIFrameElement,
  SVGElement: initialDom.window.SVGElement,
  Event: initialDom.window.Event,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});

mock.module("@/api/file-versions", () => ({
  buildFileVersionContentUrl: (fileId: string, versionNumber: number) =>
    `https://studio.test/api/files/${fileId}/versions/${versionNumber}/content`,
}));
mock.module("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("@/hooks/use-pointer-drag", () => ({
  usePointerDrag: () => () => ({ handleProps: { onPointerDown: () => {} } }),
}));
mock.module("@/hooks/use-preview-refresh-key", () => ({
  usePreviewRefreshKey: () => previewRefreshKey,
}));
mock.module("@/lib/artifact-iframe-sandbox", () => ({
  ARTIFACT_IFRAME_SANDBOX: "allow-scripts",
}));
mock.module("@/lib/prepared-preview-document-cache", () => ({
  buildPreparedPreviewDocumentCacheKey,
  buildPreparedPreviewDocumentIdentity,
  PREPARED_PREVIEW_CACHE_MAX_ENTRIES,
  PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES,
  PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS,
  PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES,
  PREPARED_PREVIEW_LOAD_TIMEOUT_MS,
  PreparedPreviewDocumentCache,
  PreparedPreviewDocumentCapacityError,
  PreparedPreviewDocumentLoadTimeoutError,
}));
mock.module("@/lib/preview-arrow-relay", () => ({
  withPreviewRuntime: (html: string) => html,
}));
mock.module("@/lib/preview-edit-protocol", () => ({
  shouldSuppressPreviewRefresh: () => false,
}));
mock.module("@/lib/preview-navigation", () => ({
  formatSlideLabel: (index: number) => `Slide ${index}`,
}));
mock.module("@/lib/reorder-list", () => ({
  moveItemTo: <T,>(items: readonly T[]) => [...items],
}));
mock.module("@/lib/storage-keys", () => ({
  STORAGE_KEYS: { authToken: "auth-token" },
}));
mock.module("@/stores/edit-store", () => ({
  useEditStore: (selector: (state: { editModeTaskId: null; editedPath: null; persistWriteSeq: number }) => unknown) =>
    selector({ editModeTaskId: null, editedPath: null, persistWriteSeq: 0 }),
}));
mock.module("@/stores/preview-store", () => ({
  usePreviewStore: (selector: (state: { refreshKey: number }) => unknown) => selector({ refreshKey: 0 }),
}));

const { HtmlPreview } = await import("../HtmlPreview");
const { useRenderedPreviewSourceStore } = await import("@/stores/rendered-preview-source-store");

interface PendingFetch {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

function setupDom(): { root: Root; container: HTMLElement } {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  if (!parsed.window.location) {
    Object.defineProperty(parsed.window, "location", { value: new URL("https://studio.test") });
  }
  Object.assign(globalThis, {
    document: parsed.document,
    window: parsed.window,
    DOMParser: parsed.window.DOMParser,
    HTMLElement: parsed.window.HTMLElement,
    HTMLIFrameElement: parsed.window.HTMLIFrameElement,
    SVGElement: parsed.window.SVGElement,
    Event: parsed.window.Event,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  if (typeof parsed.window.HTMLElement.prototype.scrollIntoView !== "function") {
    Object.defineProperty(parsed.window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: () => {},
    });
  }
  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

function iframeSrcDoc(container: HTMLElement, selector = "iframe"): string {
  const iframe = container.querySelector(selector) as (HTMLIFrameElement & { srcdoc?: string }) | null;
  return iframe?.getAttribute("srcdoc") ?? iframe?.getAttribute("srcDoc") ?? iframe?.srcDoc ?? iframe?.srcdoc ?? "";
}

function installDeferredPreviewFetch(): {
  pending: Map<string, PendingFetch>;
  rootFetches: string[];
} {
  const pending = new Map<string, PendingFetch>();
  const rootFetches: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (new URL(url).pathname.endsWith("/fonts.css")) {
      return Promise.resolve(new Response("", { status: 404 }));
    }
    rootFetches.push(url);
    return new Promise<Response>((resolve, reject) => {
      pending.set(new URL(url).pathname, { resolve, reject });
    });
  }) as typeof fetch;
  return { pending, rootFetches };
}

function settleHtml(pending: Map<string, PendingFetch>, path: string, marker: string): void {
  const request = pending.get(`/api/agent/sessions/session-1/files/${path}`);
  if (!request) throw new Error(`missing pending request for ${path}`);
  request.resolve(new Response(`<html><head></head><body>${marker}</body></html>`));
}

async function flushPreview(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  previewRefreshKey = 0;
});

describe("HtmlPreview transitions", () => {
  it("keeps the old iframe while loading and ignores stale A-to-B-to-C completions", async () => {
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();
    const renderedIdentities: Array<string | null> = [];

    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path="slides/a/index.html"
          preparedDocumentCache={cache}
          onRenderedDocumentIdentityChange={(identity) => renderedIdentities.push(identity)}
        />,
      );
    });
    settleHtml(pending, "slides/a/index.html", "slide-a");
    await flushPreview();
    expect(iframeSrcDoc(container)).toContain("slide-a");
    const iframe = container.querySelector('iframe[title="Agent preview"]');
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(renderedIdentities.at(-1)).toBe(buildPreparedPreviewDocumentIdentity("session-1", "slides/a/index.html"));

    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path="slides/b/index.html"
          preparedDocumentCache={cache}
          onRenderedDocumentIdentityChange={(identity) => renderedIdentities.push(identity)}
        />,
      );
    });
    expect(iframeSrcDoc(container)).toContain("slide-a");
    expect(renderedIdentities.at(-1)).toBeNull();

    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path="slides/c/index.html"
          preparedDocumentCache={cache}
          onRenderedDocumentIdentityChange={(identity) => renderedIdentities.push(identity)}
        />,
      );
    });
    settleHtml(pending, "slides/c/index.html", "slide-c");
    await flushPreview();
    expect(iframeSrcDoc(container)).toContain("slide-c");
    expect(renderedIdentities.at(-1)).toBe(buildPreparedPreviewDocumentIdentity("session-1", "slides/c/index.html"));

    settleHtml(pending, "slides/b/index.html", "slide-b");
    await flushPreview();
    expect(iframeSrcDoc(container)).toContain("slide-c");
    expect(iframeSrcDoc(container)).not.toContain("slide-b");

    act(() => root.unmount());
  });

  it("resolves a link clicked in the page still on screen against that page, while the next one loads", async () => {
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();
    const opened: Array<{ path: string; folder: boolean }> = [];
    const onOpenLink = (target: { path: string; folder: boolean }) => opened.push(target);
    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path="site/a/index.html" onOpenLink={onOpenLink} />);
    });
    settleHtml(pending, "site/a/index.html", "page-a");
    await flushPreview();
    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path="site/b/index.html" onOpenLink={onOpenLink} />);
    });
    expect(iframeSrcDoc(container)).toContain("page-a");

    const iframe = container.querySelector('iframe[title="Agent preview"]');
    const frameWindow = {};
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow, configurable: true });
    Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
    Object.assign(globalThis, { navigator: { userActivation: { isActive: true } } });
    window.dispatchEvent(
      Object.assign(new window.Event("message"), {
        source: frameWindow,
        data: { type: "somic:preview-open-link", ref: "pricing.html" },
      }),
    );
    expect(opened).toEqual([{ path: "site/a/pricing.html", folder: false }]);
    act(() => root.unmount());
  });

  it("replaces the old iframe with the existing full error state when replacement fails", async () => {
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();

    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path="slides/a/index.html" preparedDocumentCache={cache} />);
    });
    settleHtml(pending, "slides/a/index.html", "slide-a");
    await flushPreview();

    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path="slides/b/index.html" preparedDocumentCache={cache} />);
    });
    pending.get("/api/agent/sessions/session-1/files/slides/b/index.html")?.reject(new Error("replacement failed"));
    await flushPreview();

    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("The preview could not be reached");
    expect(container.textContent).toContain("Retry");
    expect(cache.size).toBe(1);

    act(() => root.unmount());
  });

  it("keeps useful HTML visible while a missing optional image is neutralized", async () => {
    const { root, container } = setupDom();
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/fonts.css")) return Promise.resolve(new Response("", { status: 404 }));
      if (url.endsWith("/index.html")) {
        return Promise.resolve(
          new Response('<html><body><img src="images/private.png?access_token=hostile"></body></html>'),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path="index.html"
          preparedDocumentCache={new PreparedPreviewDocumentCache()}
        />,
      );
    });
    await flushPreview();

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(container.textContent).not.toContain("Retry");
    expect(container.textContent).not.toContain("access_token");

    act(() => root.unmount());
  });

  it("renders realistic artifact metadata and copy without treating it as a private URL", async () => {
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();

    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path="landing/index.html" />);
    });
    settleHtml(
      pending,
      "landing/index.html",
      '<main class="landing Authorization" id="access_token" data-preview-state="Bearer" aria-label="Authorization"><button title="Bearer">Launch</button><a href="#details">Details</a><script>const label = "access_token";</script></main>',
    );
    await flushPreview();

    expect(container.querySelector("iframe")).not.toBeNull();
    expect(iframeSrcDoc(container)).toContain('class="landing Authorization"');
    expect(iframeSrcDoc(container)).toContain('id="access_token"');
    expect(iframeSrcDoc(container)).toContain('data-preview-state="Bearer"');
    expect(iframeSrcDoc(container)).toContain('const label = "access_token"');

    act(() => root.unmount());
  });

  it("marks the retained iframe non-interactive while the same path refreshes", async () => {
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();
    const renderedIdentities: Array<string | null> = [];
    const path = "slides/a/index.html";
    const onRenderedDocumentIdentityChange = (identity: string | null) => renderedIdentities.push(identity);

    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path={path}
          preparedDocumentCache={cache}
          onRenderedDocumentIdentityChange={onRenderedDocumentIdentityChange}
        />,
      );
    });
    settleHtml(pending, path, "first-revision");
    await flushPreview();
    expect(renderedIdentities.at(-1)).toBe(buildPreparedPreviewDocumentIdentity("session-1", path));

    previewRefreshKey = 1;
    await act(async () => {
      root.render(
        <HtmlPreview
          sessionId="session-1"
          path={path}
          preparedDocumentCache={cache}
          onRenderedDocumentIdentityChange={onRenderedDocumentIdentityChange}
        />,
      );
    });

    expect(iframeSrcDoc(container)).toContain("first-revision");
    expect(renderedIdentities.at(-1)).toBeNull();

    settleHtml(pending, path, "second-revision");
    await flushPreview();
    expect(iframeSrcDoc(container)).toContain("second-revision");
    expect(renderedIdentities.at(-1)).toBe(buildPreparedPreviewDocumentIdentity("session-1", path));

    act(() => root.unmount());
  });
});

describe("prepared preview reuse", () => {
  it("keeps a coalesced lazy full-preview load alive when one caller unmounts", async () => {
    const { root, container } = setupDom();
    const { pending, rootFetches } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();
    const path = "slides/slide-01/index.html";

    await act(async () => {
      root.render(
        <div>
          <HtmlPreview sessionId="session-1" path={path} preparedDocumentCache={cache} />
          <HtmlPreview sessionId="session-1" path={path} preparedDocumentCache={cache} />
        </div>,
      );
    });
    await flushPreview();
    expect(rootFetches).toHaveLength(1);

    await act(async () => {
      root.render(<HtmlPreview sessionId="session-1" path={path} preparedDocumentCache={cache} />);
    });
    settleHtml(pending, path, "shared-lazy-source");
    await flushPreview();

    expect(rootFetches).toHaveLength(1);
    expect(iframeSrcDoc(container, 'iframe[title="Agent preview"]')).toContain("shared-lazy-source");

    act(() => root.unmount());
  });
});

describe("the frame's source for the visual editor", () => {
  const frameNonce = (container: HTMLElement) =>
    container.querySelector('iframe[title="Agent preview"]')?.getAttribute("data-preview-document") ?? "";
  const heldSource = (nonce: string) => useRenderedPreviewSourceStore.getState().sources[nonce];

  it("is held while the frame shows it, across a hidden tab, and released on unmount, without reloading", async () => {
    useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} });
    const { root, container } = setupDom();
    const { pending, rootFetches } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();
    const render = (mode: "visible" | "hidden") =>
      act(async () => {
        root.render(
          <Activity mode={mode}>
            <HtmlPreview sessionId="session-1" path="index.html" preparedDocumentCache={cache} />
          </Activity>,
        );
      });

    await render("visible");
    settleHtml(pending, "index.html", "page");
    await flushPreview();
    const shown = frameNonce(container);
    expect(shown).not.toBe("");
    expect(heldSource(shown)).toContain("page");

    // A hidden tab releases it; shown again it is the same frame (no reload), held again.
    await render("hidden");
    await flushPreview();
    expect(heldSource(shown)).toBeUndefined();
    await render("visible");
    await flushPreview();
    expect(frameNonce(container)).toBe(shown);
    expect(heldSource(shown)).toContain("page");
    expect(rootFetches).toHaveLength(1);

    // A frame whose edit session ended stays unknown, even shown again after a hidden tab.
    act(() => useRenderedPreviewSourceStore.getState().forget(shown));
    await render("hidden");
    await render("visible");
    await flushPreview();
    expect(heldSource(shown)).toBeUndefined();

    act(() => root.unmount());
    expect(Object.keys(useRenderedPreviewSourceStore.getState().sources)).toEqual([]);
  });

  it("releases the previous document's source when the frame shows a new one", async () => {
    useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} });
    const { root, container } = setupDom();
    const { pending } = installDeferredPreviewFetch();
    const cache = new PreparedPreviewDocumentCache();
    const render = (path: string) =>
      act(async () => {
        root.render(<HtmlPreview sessionId="session-1" path={path} preparedDocumentCache={cache} />);
      });
    await render("a.html");
    settleHtml(pending, "a.html", "page-a");
    await flushPreview();
    const first = frameNonce(container);
    await render("b.html");
    settleHtml(pending, "b.html", "page-b");
    await flushPreview();
    const second = frameNonce(container);
    expect(second).not.toBe(first);
    expect(heldSource(first)).toBeUndefined();
    expect(heldSource(second)).toContain("page-b");
    act(() => root.unmount());
  });
});
