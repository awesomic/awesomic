import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";

mock.module("@/components/icons", () => ({ DownloadIcon: () => <span aria-hidden="true" /> }));
mock.module("@/components/ui", () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));
class PreviewUnavailableError extends Error {
  readonly reason = "network";
}
mock.module("@/lib/agent-preview-assets", () => ({
  AgentPreviewAssetUnavailableError: PreviewUnavailableError,
  loadPreparedAgentPreviewHtml: async () => "<!doctype html><html><body>Legacy preview</body></html>",
  previewUnavailableMessage: () => "Preview unavailable",
}));
mock.module("@/lib/artifact-iframe-sandbox", () => ({ ARTIFACT_IFRAME_SANDBOX: "allow-scripts" }));
mock.module("@/lib/artifact-preview-html", () => ({
  buildArtifactPreviewFetchInit: (token: string | null) =>
    token ? { credentials: "include", headers: { Authorization: `Bearer ${token}` } } : { credentials: "include" },
}));
mock.module("@/lib/legacy-artifact-url", () => ({
  buildLegacyArtifactDownloadUrl: () => "/api/artifacts/run-1/ui_design/download",
  buildLegacyArtifactPreviewUrl: () => "/api/artifacts/run-1/ui_design/index.html",
}));
mock.module("@/lib/storage-keys", () => ({ STORAGE_KEYS: { authToken: "auth-token" } }));

const { LegacyArtifactPreview } = await import("../LegacyArtifactPreview");

describe("LegacyArtifactPreview ZIP timeout", () => {
  it("surfaces Retry download when its own timeout aborts the request", async () => {
    const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    Object.defineProperty(parsed.window, "localStorage", { configurable: true, value: storage });
    const nativeSetTimeout = parsed.window.setTimeout.bind(parsed.window);
    parsed.window.setTimeout = ((callback: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 60_000 && typeof callback === "function") {
        queueMicrotask(() => callback(...args));
        return 1;
      }
      return nativeSetTimeout(callback, ms, ...args);
    }) as typeof parsed.window.setTimeout;
    Object.assign(globalThis, {
      document: parsed.document,
      window: parsed.window,
      DOMParser: parsed.window.DOMParser,
      HTMLElement: parsed.window.HTMLElement,
      HTMLIFrameElement: parsed.window.HTMLIFrameElement,
      SVGElement: parsed.window.SVGElement,
      Event: parsed.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    Object.assign(parsed.window, {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          abort: async () => undefined,
          close: async () => undefined,
          write: async () => undefined,
        }),
      }),
    });
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      })) as typeof fetch;

    const container = parsed.document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    await act(async () => {
      root.render(<LegacyArtifactPreview runId="run-1" phase="ui_design" />);
      await Promise.resolve();
    });
    const download = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Download ZIP"),
    );
    if (!download) throw new Error("missing download button");

    await act(async () => {
      download.click();
      for (let index = 0; index < 6; index += 1) await Promise.resolve();
    });

    expect(container.textContent).toContain("Retry download");
    expect(container.textContent).toContain("Download ZIP");
    act(() => root.unmount());
  });

  it("streams ZIP chunks to the selected file without creating a renderer blob", async () => {
    const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const storage = { getItem: () => "viewer-session-value", setItem: () => {}, removeItem: () => {} };
    Object.defineProperty(parsed.window, "localStorage", { configurable: true, value: storage });
    Object.defineProperty(parsed.window, "showSaveFilePicker", { configurable: true, value: undefined });
    const written: number[] = [];
    let closed = false;
    Object.assign(parsed.window, {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          abort: async () => undefined,
          close: async () => {
            closed = true;
          },
          write: async (chunk: Uint8Array) => {
            written.push(chunk.byteLength);
          },
        }),
      }),
    });
    Object.assign(globalThis, {
      document: parsed.document,
      window: parsed.window,
      DOMParser: parsed.window.DOMParser,
      HTMLElement: parsed.window.HTMLElement,
      HTMLIFrameElement: parsed.window.HTMLIFrameElement,
      SVGElement: parsed.window.SVGElement,
      Event: parsed.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3, 4]))) as typeof fetch;

    const container = parsed.document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    await act(async () => {
      root.render(<LegacyArtifactPreview runId="run-1" phase="ui_design" />);
      await Promise.resolve();
    });
    const download = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Download ZIP"),
    );
    if (!download) throw new Error("missing download button");

    await act(async () => {
      download.click();
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });

    expect(written).toEqual([4]);
    expect(closed).toBe(true);
    expect(container.textContent).not.toContain("Retry download");
    act(() => root.unmount());
  });

  it("uses an authenticated bounded parent fetch when the save picker is unavailable", async () => {
    const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const storage = { getItem: () => "viewer-session-value", setItem: () => {}, removeItem: () => {} };
    Object.defineProperty(parsed.window, "localStorage", { configurable: true, value: storage });
    Object.defineProperty(parsed.window, "showSaveFilePicker", { configurable: true, value: undefined });
    Object.assign(globalThis, {
      document: parsed.document,
      window: parsed.window,
      DOMParser: parsed.window.DOMParser,
      HTMLElement: parsed.window.HTMLElement,
      HTMLIFrameElement: parsed.window.HTMLIFrameElement,
      SVGElement: parsed.window.SVGElement,
      Event: parsed.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    let authorization: string | null = null;
    let objectUrlCreated = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get("Authorization");
      return new Response(new Uint8Array([1, 2, 3, 4]));
    }) as typeof fetch;
    const createObjectURL = () => {
      objectUrlCreated = true;
      return "blob:bounded-download";
    };
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = () => undefined;
    parsed.window.URL.createObjectURL = createObjectURL;
    parsed.window.URL.revokeObjectURL = () => undefined;

    const container = parsed.document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    await act(async () => {
      root.render(<LegacyArtifactPreview runId="run-1" phase="ui_design" />);
      await Promise.resolve();
    });
    const download = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Download ZIP"),
    );
    if (!download) throw new Error("missing download button");

    await act(async () => {
      download.click();
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(authorization).toBe("Bearer viewer-session-value");
    expect(objectUrlCreated).toBe(true);
    expect(container.textContent).not.toContain("Retry download");
    act(() => root.unmount());
  });
});
