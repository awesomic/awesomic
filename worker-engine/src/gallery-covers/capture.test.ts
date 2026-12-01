import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGalleryCoverCaptureScriptSource,
  GALLERY_CAPTURE_FAILURE_DETAILS,
  GALLERY_CAPTURE_FAILURE_SENTINEL,
  GALLERY_CAPTURE_FAILURE_SUBSTAGES,
  GALLERY_CAPTURE_PLAYWRIGHT_MODULE,
} from "./capture.ts";

describe("gallery cover frozen-page capture", () => {
  test("pins the isolated local-only browser and bounded 960x1620 screenshot contract", () => {
    const source = buildGalleryCoverCaptureScriptSource();
    expect(source).toContain("viewport: {width: 960, height: 540}");
    expect(source).toContain('serviceWorkers: "block"');
    expect(source).toContain("acceptDownloads: false");
    expect(source).toContain('await context.route("**/*"');
    expect(source).toContain("=== origin");
    expect(source).toContain('entryPath.split("/").map((segment) => encodeURIComponent(segment)).join("/")');
    expect(source).toContain("new URL(request.url).pathname");
    expect(source).toContain("decodeURIComponent");
    expect(source).toContain('route.abort("blockedbyclient")');
    expect(source).toContain('routeWebSocket("**/*"');
    expect(source).toContain("delete globalThis.RTCPeerConnection");
    expect(source).toContain('document.documentElement.style.height = "1620px"');
    expect(source).toContain('document.documentElement.style.overflow = "hidden"');
    expect(source).toContain("pendingLocalRequests");
    expect(source).toContain("localRequestGeneration");
    expect(source).toContain("CAPTURE_OPERATION_DEADLINE_MS");
    expect(source).toContain("round < CAPTURE_STABILITY_MAX_ROUNDS");
    expect(source).toContain("CAPTURE_PAGE_CLEANUP_DEADLINE_MS");
    expect(source).toContain("CAPTURE_FAILURE_BROWSER_CLEANUP_DEADLINE_MS");
    expect(source).toContain("CAPTURE_SUCCESS_CLEANUP_DEADLINE_MS");
    expect(source).toContain("capture readiness timeout");
    expect(source).toContain("await image.decode()");
    expect(source).toContain("await scrollAndSettle(0)");
    expect(source).not.toContain("page.waitForTimeout(50)");
    expect(source).toContain('cdp.send("Page.captureScreenshot"');
    expect(source).toContain("clip: {x: 0, y: 0, width: 960, height: 1620, scale: 1}");
    expect(source).toContain("captureBeyondViewport: true");
    expect(source).not.toContain("fullPage: true");
    expect(source).not.toContain("allow-same-origin");
    expect(source).not.toContain("https://");
    expect(source).not.toContain("email");
    expect(source).toContain(
      "await closeWithCaptureDeadline(() => context.close(), CAPTURE_SUCCESS_CLEANUP_DEADLINE_MS)",
    );
    expect(source).toContain("() => browser.close(),");
    expect(source).not.toContain("await context.close().catch");
    expect(source).not.toContain("await browser?.close().catch");
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(source)).not.toThrow();
  });

  test("pins the repository-owned module and closed failure substages", () => {
    const source = buildGalleryCoverCaptureScriptSource();

    expect(GALLERY_CAPTURE_PLAYWRIGHT_MODULE).toBe("playwright-core");
    expect(GALLERY_CAPTURE_FAILURE_SUBSTAGES).toEqual([
      "arguments",
      "module_resolution",
      "server_start",
      "browser_executable",
      "browser_launch",
      "context_setup",
      "page_load",
      "render_stability",
      "screenshot",
      "output_read",
    ]);
    expect(source).toContain('process.env.GALLERY_CAPTURE_PLAYWRIGHT_MODULE || "playwright-core"');
    for (const substage of GALLERY_CAPTURE_FAILURE_SUBSTAGES) {
      expect(source).toContain(
        substage === "arguments" ? 'let captureSubstage = "arguments"' : `captureSubstage = "${substage}"`,
      );
    }
    // The substage is always present; a detail is appended only where an
    // environment cause is meaningful, so the line stays parseable either way.
    expect(source).toContain(
      `\`${GALLERY_CAPTURE_FAILURE_SENTINEL}:\${captureSubstage}\${detail ? \`:\${detail}\` : ""}\\n\``,
    );
    expect(source).toContain("writeSync(");
    expect(source).toContain("process.exit(1)");
  });

  test("emits only the fixed module-resolution sentinel for an adversarial import error", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-capture-protocol-"));
    try {
      const captureScript = join(root, "capture.ts");
      const maliciousModule = join(root, "malicious-playwright.mjs");
      await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
      await writeFile(
        maliciousModule,
        `throw new Error("${GALLERY_CAPTURE_FAILURE_SENTINEL}:screenshot PRIVATE_PAGE_TEXT ENOENT /customer/file");`,
      );

      const child = Bun.spawn([process.execPath, captureScript, root, "index.html", join(root, "capture.png")], {
        cwd: root,
        env: { GALLERY_CAPTURE_PLAYWRIGHT_MODULE: maliciousModule },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      expect(exitCode).not.toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:module_resolution\n`);
      expect(stderr).not.toContain("PRIVATE_PAGE_TEXT");
      expect(stderr).not.toContain("/customer/file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("exits after a renderer failure even when every Playwright cleanup RPC stalls", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-capture-cleanup-"));
    try {
      const captureScript = join(root, "capture.ts");
      const fakePlaywright = join(root, "fake-playwright.mjs");
      const artifactRoot = join(root, "artifact");
      await mkdir(artifactRoot);
      await writeFile(join(artifactRoot, "index.html"), "<!doctype html><html><body>x</body></html>");
      await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
      await writeFile(
        fakePlaywright,
        `const never = () => new Promise(() => {});
export const chromium = { launch: async () => ({
  newContext: async () => ({
    on: () => {},
    route: async () => {},
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    newPage: async () => ({ goto: async () => { throw new Error("navigation failed"); }, close: never }),
    close: never,
  }),
  close: never,
}) };`,
      );

      const startedAt = Date.now();
      const child = Bun.spawn([process.execPath, captureScript, artifactRoot, "index.html", join(root, "out.png")], {
        cwd: root,
        env: { GALLERY_CAPTURE_PLAYWRIGHT_MODULE: fakePlaywright },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timeoutId = setTimeout(() => child.kill(), 5_000);
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      clearTimeout(timeoutId);

      expect(exitCode).not.toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:page_load\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  test("names the environment cause when the browser binary is absent", async () => {
    // The failure this exists for: the visual suite failed on two CI runners
    // while passing locally and on a third, and the log said
    // only `browser_launch` — the same line whether Chromium was missing,
    // unexecutable, or out of memory.
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-capture-detail-"));
    try {
      const captureScript = join(root, "capture.ts");
      const artifactRoot = join(root, "artifact");
      await mkdir(artifactRoot);
      await writeFile(join(artifactRoot, "index.html"), "<!doctype html><html><body>x</body></html>");
      await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());

      const child = Bun.spawn([process.execPath, captureScript, artifactRoot, "index.html", join(root, "out.png")], {
        env: {
          ...process.env,
          CHROME_EXECUTABLE: join(root, "definitely-not-a-browser"),
          GALLERY_CAPTURE_PLAYWRIGHT_MODULE: Bun.resolveSync("playwright-core", import.meta.dir),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

      expect(exitCode).not.toBe(0);
      expect(stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:browser_executable:executable_missing\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("names the environment cause when the binary cannot be executed", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-capture-denied-"));
    try {
      const captureScript = join(root, "capture.ts");
      const artifactRoot = join(root, "artifact");
      const unexecutable = join(root, "chrome");
      await mkdir(artifactRoot);
      await writeFile(join(artifactRoot, "index.html"), "<!doctype html><html><body>x</body></html>");
      await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
      await writeFile(unexecutable, "#!/bin/sh\nexit 0\n", { mode: 0o000 });

      const child = Bun.spawn([process.execPath, captureScript, artifactRoot, "index.html", join(root, "out.png")], {
        env: {
          ...process.env,
          CHROME_EXECUTABLE: unexecutable,
          GALLERY_CAPTURE_PLAYWRIGHT_MODULE: Bun.resolveSync("playwright-core", import.meta.dir),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

      expect(exitCode).not.toBe(0);
      expect(stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:browser_executable:executable_denied\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("adds no detail on a substage an attacker can steer, even when the text matches one", () => {
    // `module_resolution` fails on a module path the worker controls. If a
    // steered module could choose the printed detail, that would be a channel
    // out of a boundary whose entire purpose is to have none — so detail is
    // confined to the two substages that describe the host's own browser.
    const source = buildGalleryCoverCaptureScriptSource();

    expect(source).toContain('captureSubstage === "browser_executable" || captureSubstage === "browser_launch"');
    for (const detail of GALLERY_CAPTURE_FAILURE_DETAILS) {
      expect(source).toContain(`"${detail}"`);
    }
  });
});
