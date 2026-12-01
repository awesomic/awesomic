import { beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";

const PPTX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]);
let sidecarSlides: unknown[] = [];
let routeHandler: ((route: FakeRoute) => Promise<void> | void) | null = null;
let websocketClosed = 0;
let contextOptions: Record<string, unknown> | null = null;
let initScripts = 0;
let requestedDuringSetContent: string | null = null;

interface FakeRoute {
  request(): { url(): string };
  fulfill(options: { body: Uint8Array; contentType: string }): Promise<void>;
  abort(reason: string): Promise<void>;
}

mock.module("../../pptx-sidecar-client.ts", () => ({
  renderPptx: async ({ slides }: { slides: unknown[] }) => {
    sidecarSlides = slides;
    return PPTX;
  },
}));

mock.module("playwright-core", () => ({
  chromium: {
    launch: async () => ({
      newContext: async (options: Record<string, unknown>) => {
        contextOptions = options;
        return {
          route: async (_pattern: string, handler: typeof routeHandler) => {
            routeHandler = handler;
          },
          routeWebSocket: async (
            _pattern: string,
            handler: (socket: { url(): string; close(): void; connectToServer(): void }) => unknown,
          ) => {
            // An internal socket: both the egress guard and the closed bundle refuse it.
            await handler({
              url: () => "ws://127.0.0.1/socket",
              close: () => (websocketClosed += 1),
              connectToServer: () => undefined,
            });
          },
          on: () => undefined,
          once: () => undefined,
          cookies: async () => [],
          addInitScript: async () => {
            initScripts += 1;
          },
          newPage: async () => ({
            setContent: async () => {
              if (!requestedDuringSetContent || !routeHandler) return;
              await routeHandler({
                request: () => ({ url: () => requestedDuringSetContent as string }),
                fulfill: async () => undefined,
                abort: async () => undefined,
              });
            },
            evaluate: async () => undefined,
            screenshot: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            close: async () => undefined,
          }),
          close: async () => undefined,
        };
      },
      close: async () => undefined,
    }),
  },
}));

let renderScreenshotPptxBytes: typeof import("../pptx-screens.ts").renderScreenshotPptxBytes;

beforeAll(async () => {
  ({ renderScreenshotPptxBytes } = await import("../pptx-screens.ts"));
});

beforeEach(() => {
  sidecarSlides = [];
  routeHandler = null;
  websocketClosed = 0;
  contextOptions = null;
  initScripts = 0;
  requestedDuringSetContent = null;
});

describe("renderScreenshotPptxBytes", () => {
  it("rasterizes exact ordered HTML and isolates Chromium egress", async () => {
    const requested: string[] = [];
    const bytes = await renderScreenshotPptxBytes({
      slides: [
        { html: "<h1>two</h1>", baseHref: "https://presentation-export.invalid/deck/slides/slide-02/" },
        { html: "<h1>one</h1>", baseHref: "https://presentation-export.invalid/deck/slides/slide-01/" },
      ],
      signal: new AbortController().signal,
      resolveAsset: async (url) => {
        requested.push(url);
        return url.endsWith("tokens.css")
          ? { body: new TextEncoder().encode("body{}"), contentType: "text/css" }
          : null;
      },
    });

    expect(bytes).toEqual(PPTX);
    expect(sidecarSlides).toHaveLength(2);
    expect(contextOptions).toMatchObject({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 2,
      serviceWorkers: "block",
      // Confined: every request the slide makes goes through the egress proxy,
      // including channels the asset route never sees.
      proxy: { server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/) },
    });
    expect(initScripts).toBe(2);
    expect(websocketClosed).toBe(4);

    let fulfilled = false;
    await routeHandler?.({
      request: () => ({ url: () => "https://presentation-export.invalid/deck/tokens.css" }),
      fulfill: async () => {
        fulfilled = true;
      },
      abort: async () => undefined,
    });
    expect(fulfilled).toBe(true);
    expect(requested).toContain("https://presentation-export.invalid/deck/tokens.css");
  });

  it("aborts and fails a slide when a requested asset has no authorized source", async () => {
    requestedDuringSetContent = "https://example.com/x.png";
    await expect(
      renderScreenshotPptxBytes({
        slides: [{ html: "<img src='https://example.com/x.png'>", baseHref: "https://presentation-export.invalid/" }],
        signal: new AbortController().signal,
        resolveAsset: async () => null,
      }),
    ).rejects.toMatchObject({ code: "presentation_source_invalid" });
    expect(sidecarSlides).toHaveLength(0);
  });
});
