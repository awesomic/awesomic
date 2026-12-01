import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { buildLandingQualityReceipt, landingRuntimeDependenciesFromRequests } from "../landing-quality-receipt.ts";
import { serveLandingDirectory } from "../landing-runtime-server.ts";
import { launchHeadlessChromium } from "../playwright-launch.ts";

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "landing-runtime-server-"));
  await Promise.all([
    mkdir(join(root, "images"), { recursive: true }),
    mkdir(join(root, "chunks"), { recursive: true }),
    mkdir(join(root, "fonts"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(root, "images/photo-1.png"), Buffer.from("runtime-image")),
    writeFile(join(root, "chunks/theme.css"), "body { color: rgb(1 2 3); }"),
    writeFile(join(root, "fonts/runtime.woff2"), Buffer.from("runtime-font")),
  ]);
  await writeFile(
    join(root, "index.html"),
    `<!doctype html>
      <html><head></head><body><main>Runtime landing</main>
      <script>
        const imageNumber = 1;
        const image = document.createElement("img");
        image.src = "images/photo-" + imageNumber + ".png";
        document.body.append(image);

        const theme = "theme";
        const stylesheet = document.createElement("link");
        stylesheet.rel = "stylesheet";
        stylesheet.href = "chunks/" + theme + ".css";
        document.head.append(stylesheet);

        const fontName = "runtime";
        window.runtimeAssetsLoaded = Promise.all([
          image.decode().catch(() => undefined),
          fetch("fonts/" + fontName + ".woff2?revision=1").then((response) => response.arrayBuffer()),
        ]);
      </script></body></html>`,
  );
  browser = await launchHeadlessChromium();
});

afterAll(async () => {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}, 60_000);

describe("landing runtime dependency inventory", () => {
  test("records concrete assets created by JavaScript and binds them into the receipt", async () => {
    const runtime = await serveLandingDirectory(root);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${runtime.port}/index.html`, { waitUntil: "networkidle" });
      await page.evaluate(
        () => (window as typeof window & { runtimeAssetsLoaded: Promise<unknown> }).runtimeAssetsLoaded,
      );

      const receipt = await buildLandingQualityReceipt({
        workspaceRoot: root,
        filePath: join(root, "index.html"),
        runtimeDependencies: landingRuntimeDependenciesFromRequests({
          workspaceRoot: root,
          filePath: join(root, "index.html"),
          requests: runtime.requests,
        }),
      });
      expect(receipt).not.toHaveProperty("report_sha256");

      const loadedPaths = receipt.runtime_dependencies
        .filter((dependency) => dependency.status === 200 && dependency.sha256 !== null)
        .map((dependency) => dependency.path);
      expect(loadedPaths).toEqual(["chunks/theme.css", "fonts/runtime.woff2", "images/photo-1.png", "index.html"]);
      expect(receipt.runtime_dependencies.every((dependency) => /^[a-f0-9]{64}$/.test(dependency.sha256 ?? ""))).toBe(
        true,
      );
    } finally {
      await context.close();
      await closeServer(runtime.server);
    }
  });
});

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
