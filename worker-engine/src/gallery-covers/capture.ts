export const GALLERY_CAPTURE_PLAYWRIGHT_MODULE = "playwright-core";
export const GALLERY_CAPTURE_FAILURE_SENTINEL = "SOMIC_GALLERY_CAPTURE_FAILURE_V1";
export const GALLERY_CAPTURE_FAILURE_SUBSTAGES = [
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
] as const;

export type GalleryCaptureFailureSubstage = (typeof GALLERY_CAPTURE_FAILURE_SUBSTAGES)[number];

/**
 * Closed set of environment causes the capture child may name alongside its
 * substage, as `<SENTINEL>:<substage>:<detail>`.
 *
 * A substage alone says WHERE it broke, never WHY, so every `browser_launch`
 * failure on CI looks identical whether Chromium is absent, unexecutable, or
 * out of shared memory. That cost real time: the visual suite failed on two
 * CI runners while passing locally and on a third, and no log line could distinguish those causes.
 *
 * These are matched against the thrown error, never echoed from it. The capture
 * child renders a CUSTOMER's page, so its error text can carry page content and
 * customer paths — which is why the sentinel exists and why `capture.test.ts`
 * pins that an adversarial error leaks nothing. A fixed vocabulary keeps that
 * property: an unrecognized error contributes no detail at all.
 */
export const GALLERY_CAPTURE_FAILURE_DETAILS = [
  /** The browser binary or its channel is not installed where Playwright looked. */
  "executable_missing",
  /** The binary exists but the OS refused to run it (permissions, noexec mount). */
  "executable_denied",
  /** A shared library the browser needs is absent from the host. */
  "host_libraries_missing",
  /** The kernel refused more shared memory or processes — a loaded runner. */
  "host_resources_exhausted",
  /** The browser was launched but did not become usable in time. */
  "launch_timeout",
] as const;

export type GalleryCaptureFailureDetail = (typeof GALLERY_CAPTURE_FAILURE_DETAILS)[number];

/** Repository-owned, sandbox-local browser capture. Inputs are worker-authored argv. */
export function buildGalleryCoverCaptureScriptSource(): string {
  return `import {constants, writeSync} from "node:fs";
import {access, readFile, writeFile} from "node:fs/promises";
import {extname, posix, resolve, sep} from "node:path";

let captureSubstage = "arguments";
const captureMain = async () => {
const [sourceRootArg, entryPath, outputPathArg] = process.argv.slice(2);
if (!sourceRootArg || !entryPath || !outputPathArg) throw new Error("invalid capture arguments");
const sourceRoot = resolve(sourceRootArg);
const outputPath = resolve(outputPathArg);
const encodedEntryPath = entryPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
const CAPTURE_OPERATION_DEADLINE_MS = 3000;
const CAPTURE_STABILITY_MAX_ROUNDS = 2;
const CAPTURE_PAGE_CLEANUP_DEADLINE_MS = 250;
const CAPTURE_FAILURE_BROWSER_CLEANUP_DEADLINE_MS = 1500;
const CAPTURE_SUCCESS_CLEANUP_DEADLINE_MS = 5000;
const CAPTURE_IDLE_MS = 400;
const CAPTURE_POST_DECODE_IDLE_MS = 100;
const CAPTURE_POLL_MS = 25;
const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
const closeWithCaptureDeadline = async (operation, deadlineMs) => {
  let timer;
  const running = Promise.resolve().then(operation);
  running.catch(() => undefined);
  const outcome = await Promise.race([
    running.then(() => "completed", () => "failed"),
    new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), deadlineMs);
    }),
  ]);
  clearTimeout(timer);
  return outcome;
};
captureSubstage = "module_resolution";
const playwrightModule = process.env.GALLERY_CAPTURE_PLAYWRIGHT_MODULE || ${JSON.stringify(GALLERY_CAPTURE_PLAYWRIGHT_MODULE)};
const {chromium} = await import(playwrightModule);
const mimeTypes = new Map([
  [".avif", "image/avif"], [".css", "text/css"], [".gif", "image/gif"], [".html", "text/html"], [".htm", "text/html"],
  [".ico", "image/x-icon"], [".jpeg", "image/jpeg"], [".jpg", "image/jpeg"], [".js", "application/javascript"],
  [".json", "application/json"], [".mjs", "application/javascript"], [".mp3", "audio/mpeg"], [".mp4", "video/mp4"],
  [".png", "image/png"], [".svg", "image/svg+xml"], [".ttf", "font/ttf"], [".wasm", "application/wasm"],
  [".wav", "audio/wav"], [".webm", "video/webm"], [".webp", "image/webp"], [".woff", "font/woff"], [".woff2", "font/woff2"],
]);
captureSubstage = "server_start";
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    let relativePath = "";
    try {
      relativePath = decodeURIComponent(new URL(request.url).pathname).replace(/^\\/+/, "");
    } catch {
      return new Response(null, {status: 400});
    }
    if (!relativePath || relativePath.includes("\\\\") || relativePath.includes("\\0") || posix.normalize(relativePath) !== relativePath || relativePath.split("/").some((part) => !part || part === "." || part === "..")) {
      return new Response(null, {status: 404});
    }
    const filePath = resolve(sourceRoot, ...relativePath.split("/"));
    if (!filePath.startsWith(sourceRoot + sep)) return new Response(null, {status: 404});
    try {
      const bytes = await readFile(filePath);
      return new Response(bytes, {headers: {"Content-Type": mimeTypes.get(extname(filePath).toLowerCase()) || "application/octet-stream"}});
    } catch {
      return new Response(null, {status: 404});
    }
  },
});
const origin = \`http://127.0.0.1:\${server.port}\`;
let browser;
let captureCompleted = false;
try {
  captureSubstage = "browser_executable";
  if (process.env.CHROME_EXECUTABLE) await access(process.env.CHROME_EXECUTABLE, constants.X_OK);
  captureSubstage = "browser_launch";
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_EXECUTABLE ? {executablePath: process.env.CHROME_EXECUTABLE} : {channel: "chromium-headless-shell"}),
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  captureSubstage = "context_setup";
  const context = await browser.newContext({viewport: {width: 960, height: 540}, serviceWorkers: "block", acceptDownloads: false});
  const pendingLocalRequests = new Set();
  let localRequestGeneration = 0;
  const isLocalRequest = (request) => {
    try {
      return new URL(request.url()).origin === origin;
    } catch {
      return false;
    }
  };
  context.on("request", (request) => {
    if (isLocalRequest(request)) {
      pendingLocalRequests.add(request);
      localRequestGeneration += 1;
    }
  });
  context.on("requestfinished", (request) => pendingLocalRequests.delete(request));
  context.on("requestfailed", (request) => pendingLocalRequests.delete(request));
  await context.route("**/*", async (route) => {
    try {
      if (new URL(route.request().url()).origin === origin) await route.continue();
      else await route.abort("blockedbyclient");
    } catch {
      await route.abort("blockedbyclient");
    }
  });
  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.addInitScript(() => {
    try {
      delete globalThis.RTCPeerConnection;
      delete globalThis.webkitRTCPeerConnection;
    } catch {}
  });
  const page = await context.newPage();
  const closePageBounded = async () => {
    await closeWithCaptureDeadline(() => page.close(), CAPTURE_PAGE_CLEANUP_DEADLINE_MS);
  };
  const withCaptureDeadline = async (operation, timeoutMs = CAPTURE_OPERATION_DEADLINE_MS) => {
    let timer;
    const running = Promise.resolve().then(operation);
    running.catch(() => undefined);
    let outcome;
    try {
      outcome = await Promise.race([
        running.then(() => "completed"),
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === "completed") return running;
    await closePageBounded();
    throw new Error("capture readiness timeout");
  };
  const waitForLocalIdle = async (quietMilliseconds = CAPTURE_IDLE_MS) => {
    let quietSince;
    while (true) {
      if (pendingLocalRequests.size === 0) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= quietMilliseconds) return;
      } else {
        quietSince = undefined;
      }
      await delay(CAPTURE_POLL_MS);
    }
  };
  const waitForRenderStability = async () => {
    // Every browser call and quiet window gets its own deadline: a whole round shares time with our own 1s of quiet
    // windows, so a starved host whose calls still progress ran out of it. Still-busy pages fail after the round cap.
    for (let round = 0; round < CAPTURE_STABILITY_MAX_ROUNDS; round += 1) {
      const generationBefore = localRequestGeneration;
      for (let phase = 0; phase < 2; phase += 1) {
        await withCaptureDeadline(() => page.evaluate(() => new Promise((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(resolveFrame)))));
        await withCaptureDeadline(() => waitForLocalIdle(CAPTURE_IDLE_MS));
        await withCaptureDeadline(() => page.evaluate(async () => {
          const relevantImages = [...document.images].filter((image) => {
            const bounds = image.getBoundingClientRect();
            return bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < innerHeight
              && bounds.right > 0 && bounds.left < innerWidth && Boolean(image.currentSrc || image.src);
          });
          await Promise.all(relevantImages.map(async (image) => {
            if (!image.complete) {
              await new Promise((resolveImage, rejectImage) => {
                image.addEventListener("load", resolveImage, {once: true});
                image.addEventListener("error", () => rejectImage(new Error("local image failed")), {once: true});
              });
            }
            await image.decode();
          }));
          const videos = [...document.querySelectorAll("video")].filter((video) => {
            const bounds = video.getBoundingClientRect();
            const source = video.currentSrc || video.src || video.querySelector("source[src]")?.src;
            return bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < innerHeight
              && bounds.right > 0 && bounds.left < innerWidth && source && new URL(source).origin === location.origin;
          });
          await Promise.all(videos.map(async (video) => {
            video.pause();
            if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
              await new Promise((resolveVideo, rejectVideo) => {
                video.addEventListener("loadeddata", resolveVideo, {once: true});
                video.addEventListener("error", () => rejectVideo(new Error("local video failed")), {once: true});
                video.load();
              });
            }
            video.pause();
            // Retain the browser-selected frame, including an authored #t fragment.
            if (video.seeking) {
              await new Promise((resolveSeek, rejectSeek) => {
                video.addEventListener("seeked", resolveSeek, {once: true});
                video.addEventListener("error", () => rejectSeek(new Error("local video seek failed")), {once: true});
              });
            }
            if (!video.videoWidth || !video.videoHeight || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) throw new Error("local video undecoded");
          }));
        }));
        await withCaptureDeadline(() => waitForLocalIdle(CAPTURE_POST_DECODE_IDLE_MS));
      }
      if (localRequestGeneration === generationBefore) return;
    }
    throw new Error("capture readiness timeout");
  };
  const scrollAndSettle = async (top) => {
    await withCaptureDeadline(() => page.evaluate((scrollTop) => window.scrollTo(0, scrollTop), top));
    await waitForRenderStability();
  };
  try {
    captureSubstage = "page_load";
    await page.goto(\`\${origin}/\${encodedEntryPath}\`, {waitUntil: "load", timeout: 15000});
    captureSubstage = "render_stability";
    await withCaptureDeadline(() => page.evaluate(() => document.fonts.ready));
    for (const offset of [0, 540, 1080]) {
      await scrollAndSettle(offset);
    }
    await withCaptureDeadline(() => page.evaluate(() => {
      document.documentElement.style.height = "1620px";
      document.documentElement.style.overflow = "hidden";
      document.body.style.height = "1620px";
      document.body.style.overflow = "hidden";
    }));
    await scrollAndSettle(0);
    captureSubstage = "screenshot";
    const cdp = await context.newCDPSession(page);
    const screenshot = await withCaptureDeadline(() => cdp.send("Page.captureScreenshot", {
      format: "png",
      clip: {x: 0, y: 0, width: 960, height: 1620, scale: 1},
      captureBeyondViewport: true,
    }), 5000);
    await writeFile(outputPath, Buffer.from(screenshot.data, "base64"));
    captureCompleted = true;
  } finally {
    await closePageBounded();
    // A timed-out renderer is already known to be poisoned. Closing its context
    // travels through that same renderer, so let the browser owner terminate the
    // whole process instead of stacking another cleanup wait first.
    if (captureCompleted) {
      await closeWithCaptureDeadline(() => context.close(), CAPTURE_SUCCESS_CLEANUP_DEADLINE_MS);
    }
  }
} finally {
  const browserCleanup = browser
    ? await closeWithCaptureDeadline(
        () => browser.close(),
        captureCompleted ? CAPTURE_SUCCESS_CLEANUP_DEADLINE_MS : CAPTURE_FAILURE_BROWSER_CLEANUP_DEADLINE_MS,
      )
    : "completed";
  if (browserCleanup !== "completed") throw new Error("capture browser cleanup failed");
  server.stop(true);
}
captureSubstage = "output_read";
const capture = await readFile(outputPath);
if (capture.length < 8 || !capture.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
  throw new Error("invalid capture output");
}
};
// Match the thrown error against a fixed vocabulary and report the CODE, never
// the message. The child renders a customer page, so its error text may carry
// page content or customer paths; matching keeps the leak-proof property the
// sentinel exists for while still saying WHY a launch failed.
const captureFailureDetail = (error) => {
  const text = error instanceof Error ? \`\${error.name}: \${error.message}\` : String(error);
  if (/Executable doesn't exist|browserType\\.launch: .*not found|ENOENT/i.test(text)) return "executable_missing";
  if (/EACCES|Permission denied|ETXTBSY|not executable/i.test(text)) return "executable_denied";
  if (/error while loading shared libraries|cannot open shared object file|libnss3|libatk/i.test(text)) {
    return "host_libraries_missing";
  }
  if (/ENOMEM|Cannot allocate memory|EAGAIN|Resource temporarily unavailable|No space left on device/i.test(text)) {
    return "host_resources_exhausted";
  }
  if (/Timeout .*exceeded|timed out/i.test(text)) return "launch_timeout";
  return undefined;
};
try {
  await captureMain();
} catch (error) {
  // Detail only where an environment cause is meaningful. The earlier substages
  // fail on argv or a module the worker controls, and an attacker who steers
  // that module could otherwise pick which detail we print — a channel, however
  // narrow, out of a boundary whose whole purpose is to have none.
  const detail = captureSubstage === "browser_executable" || captureSubstage === "browser_launch"
    ? captureFailureDetail(error)
    : undefined;
  writeSync(
    process.stderr.fd,
    \`${GALLERY_CAPTURE_FAILURE_SENTINEL}:\${captureSubstage}\${detail ? \`:\${detail}\` : ""}\\n\`,
  );
  // This script owns one isolated browser. A failed renderer can also wedge
  // Playwright's cleanup RPCs; exiting triggers Playwright's synchronous exit
  // handler, which kills the launched browser process group.
  process.exit(1);
}
`;
}
