import { readFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "../shared/html-asset-refs.ts";

export interface PresentationRenderFitInput {
  rootDir: string;
  slidePaths: readonly string[];
  viewport?: {
    width: number;
    height: number;
  };
  browserFactory?: () => Promise<PresentationRenderFitBrowser>;
}

export interface PresentationRenderFitSlide {
  path: string;
  title: string;
  scrollWidth: number;
  scrollHeight: number;
  horizontalOverflow: boolean;
  verticalOverflow: boolean;
  missingAssets: string[];
}

export interface PresentationRenderFitIssue {
  path: string;
  message: string;
}

export interface PresentationRenderFitResult {
  ok: boolean;
  issues: PresentationRenderFitIssue[];
  slides: PresentationRenderFitSlide[];
}

interface PresentationRenderFitBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<PresentationRenderFitContext>;
  close(): Promise<void>;
}

interface PresentationRenderFitContext {
  newPage(): Promise<PresentationRenderFitPage>;
  close(): Promise<void>;
}

interface PresentationRenderFitPage {
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const OVERFLOW_TOLERANCE_PX = 4;
const AUTOMATIC_BROWSER_REQUEST_PATHS = new Set(["favicon.ico"]);

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css",
  ".gif": "image/gif",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export async function validatePresentationRenderFit(
  input: PresentationRenderFitInput,
): Promise<PresentationRenderFitResult> {
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  const rootDir = resolve(input.rootDir);
  const { server, port, missingPaths, authoredRequestPaths } = await serveRoot(rootDir);
  const browser = input.browserFactory
    ? await input.browserFactory()
    : ((await launchHeadlessChromium()) as PresentationRenderFitBrowser);
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const slides: PresentationRenderFitSlide[] = [];
  const issues: PresentationRenderFitIssue[] = [];

  try {
    for (const slidePath of input.slidePaths) {
      missingPaths.length = 0;
      authoredRequestPaths.clear();
      await page.goto(`http://127.0.0.1:${port}/${encodeURI(slidePath)}`, {
        waitUntil: "load",
        timeout: 15_000,
      });
      const metrics = await page.evaluate(async () => {
        await document.fonts?.ready;
        const root = document.documentElement;
        const body = document.body;
        return {
          title: document.title,
          scrollWidth: Math.max(root.scrollWidth, body.scrollWidth),
          scrollHeight: Math.max(root.scrollHeight, body.scrollHeight),
        };
      });
      const horizontalOverflow = metrics.scrollWidth > viewport.width + OVERFLOW_TOLERANCE_PX;
      const verticalOverflow = metrics.scrollHeight > viewport.height + OVERFLOW_TOLERANCE_PX;
      const missingAssets = [...new Set(missingPaths)];
      slides.push({
        path: slidePath,
        title: metrics.title,
        scrollWidth: metrics.scrollWidth,
        scrollHeight: metrics.scrollHeight,
        horizontalOverflow,
        verticalOverflow,
        missingAssets,
      });

      if (horizontalOverflow || verticalOverflow) {
        issues.push({
          path: slidePath,
          message: `${slidePath} exceeds ${viewport.width}x${viewport.height} viewport (${metrics.scrollWidth}x${metrics.scrollHeight})`,
        });
      }
      if (missingAssets.length > 0) {
        issues.push({
          path: slidePath,
          message: `${slidePath} has missing local assets: ${missingAssets.join(", ")}`,
        });
      }
    }
  } finally {
    await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    await closeServer(server);
  }

  return {
    ok: issues.length === 0,
    issues,
    slides,
  };
}

async function serveRoot(rootDir: string): Promise<{
  server: HttpServer;
  port: number;
  missingPaths: string[];
  authoredRequestPaths: Set<string>;
}> {
  const missingPaths: string[] = [];
  const authoredRequestPaths = new Set<string>();
  return new Promise((resolveServer, reject) => {
    const server = createServer(async (req, res) => {
      let urlPath: string;
      try {
        const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        urlPath = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      const filePath = resolve(rootDir, urlPath || "index.html");
      if (filePath !== rootDir && !filePath.startsWith(`${rootDir}${sep}`)) {
        res.writeHead(403);
        res.end();
        return;
      }

      try {
        const data = await readFile(filePath);
        const extension = extname(filePath).toLowerCase();
        const authoredRefs =
          extension === ".html"
            ? extractLocalAssetRefs(data.toString("utf-8"), {
                sourcePath: urlPath,
                includeRootAbsolute: true,
              })
            : extension === ".css"
              ? extractLocalCssAssetRefs(data.toString("utf-8"), {
                  sourcePath: urlPath,
                  includeRootAbsolute: true,
                })
              : [];
        for (const ref of authoredRefs) {
          const requestPath = ref.startsWith("/") ? ref.replace(/^\/+/, "") : normalize(join(dirname(urlPath), ref));
          authoredRequestPaths.add(requestPath);
        }
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[extension] ?? "application/octet-stream",
        });
        res.end(data);
      } catch {
        if (!AUTOMATIC_BROWSER_REQUEST_PATHS.has(urlPath) || authoredRequestPaths.has(urlPath)) {
          missingPaths.push(urlPath);
        }
        res.writeHead(404);
        res.end();
      }
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("presentation render-fit server did not expose a TCP port"));
        return;
      }
      resolveServer({ server, port: address.port, missingPaths, authoredRequestPaths });
    });
  });
}

async function closeServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}
