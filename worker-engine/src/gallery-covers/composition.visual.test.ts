import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHROMIUM_LAUNCH_TIMEOUT_MS, launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { buildGalleryCoverCaptureScriptSource, GALLERY_CAPTURE_FAILURE_SENTINEL } from "./capture.ts";
import { GALLERY_COVER_PROFILE } from "./profile.ts";

const WIDTH = 960;
const FRAME_HEIGHT = 540;
const CAPTURE_HEIGHT = FRAME_HEIGHT * 3;

beforeAll(async () => {
  // Production capture errors are deliberately sanitized. Check the test host
  // before opening any fixture so a broken browser reports its actual cause.
  const browser = await launchHeadlessChromium().catch((cause) => {
    throw new Error("Gallery capture browser prerequisite failed before fixture navigation", { cause });
  });
  try {
    expect(browser.isConnected()).toBe(true);
  } finally {
    await browser.close();
  }
}, CHROMIUM_LAUNCH_TIMEOUT_MS + 10_000);

interface FramePixels {
  average: [number, number, number];
  nonWhiteRatio: number;
}

async function runCapture(
  captureScript: string,
  artifactRoot: string,
  entryPath: string,
  capturePath: string,
  timeout = 20_000,
): Promise<{ capture?: Buffer; elapsedMs: number; exitCode: number; stderr: string }> {
  const env = { ...process.env };
  delete env.CHROME_EXECUTABLE;
  env.GALLERY_CAPTURE_PLAYWRIGHT_MODULE = Bun.resolveSync("playwright-core", import.meta.dir);
  const startedAt = Date.now();
  const child = Bun.spawn(["bun", captureScript, artifactRoot, entryPath, capturePath], {
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const timeoutId = setTimeout(() => child.kill(), timeout);
  const exitCode = await child.exited;
  clearTimeout(timeoutId);
  const stderr = await new Response(child.stderr).text();
  return {
    capture: exitCode === 0 ? await readFile(capturePath) : undefined,
    elapsedMs: Date.now() - startedAt,
    exitCode,
    stderr,
  };
}

function solidPage([red, green, blue]: readonly [number, number, number], label: string): string {
  return `<!doctype html><html><head><style>html,body{margin:0}body{height:1620px;background:rgb(${red},${green},${blue});color:white}</style></head><body>${label}</body></html>`;
}

test("real frozen-page capture keeps first, middle, and last cover frames visible and distinct", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-visual-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeFile(
    join(artifactRoot, "index.html"),
    `<!doctype html><html><head><style>*{box-sizing:border-box}html,body{margin:0}section{height:100vh;display:grid;place-items:center;color:#fff;font:900 96px/1 Arial}.first{background:#d92727}.middle{background:#16823c}.last{background:#1769d2}</style></head><body><section class="first">FIRST</section><section class="middle">MIDDLE</section><section class="last">LAST</section></body></html>`,
  );

  try {
    const captured = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(captured.exitCode, captured.stderr).toBe(0);
    const capture = captured.capture as Buffer;
    expect((await stat(capturePath)).size).toBeLessThanOrEqual(GALLERY_COVER_PROFILE.maxCaptureBytes);

    const browser = await launchHeadlessChromium();
    try {
      const context = await browser.newContext({ viewport: { width: WIDTH, height: CAPTURE_HEIGHT } });
      try {
        const page = await context.newPage();
        const offsets = [0, Math.round(((72 - 24) / (143 - 24)) * 1080), 1080];
        const frames = await page.evaluate(
          async ({ source, offsets: frameOffsets, width, frameHeight, captureHeight }) => {
            const image = new Image();
            image.src = source;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = captureHeight;
            const context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) throw new Error("2D canvas unavailable");
            context.drawImage(image, 0, 0);
            return frameOffsets.map((offset): FramePixels => {
              const pixels = context.getImageData(0, offset, width, frameHeight).data;
              let red = 0;
              let green = 0;
              let blue = 0;
              let nonWhite = 0;
              let samples = 0;
              for (let index = 0; index < pixels.length; index += 4 * 16) {
                const r = pixels[index] ?? 255;
                const g = pixels[index + 1] ?? 255;
                const b = pixels[index + 2] ?? 255;
                red += r;
                green += g;
                blue += b;
                if (r < 245 || g < 245 || b < 245) nonWhite += 1;
                samples += 1;
              }
              return {
                average: [red / samples, green / samples, blue / samples],
                nonWhiteRatio: nonWhite / samples,
              };
            });
          },
          {
            source: `data:image/png;base64,${capture.toString("base64")}`,
            offsets,
            width: WIDTH,
            frameHeight: FRAME_HEIGHT,
            captureHeight: CAPTURE_HEIGHT,
          },
        );

        expect(frames).toHaveLength(3);
        for (const frame of frames) expect(frame.nonWhiteRatio).toBeGreaterThan(0.95);
        expect(colorDistance(frames[0] as FramePixels, frames[1] as FramePixels)).toBeGreaterThan(70);
        expect(colorDistance(frames[1] as FramePixels, frames[2] as FramePixels)).toBeGreaterThan(70);
        expect(colorDistance(frames[0] as FramePixels, frames[2] as FramePixels)).toBeGreaterThan(70);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("capture clamps a four-viewport frozen page to the renderer's exact 960x1620 input", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-four-section-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeFile(
    join(artifactRoot, "index.html"),
    `<!doctype html><html><head><style>*{box-sizing:border-box}html,body{margin:0}nav{position:sticky;top:0;height:64px;backdrop-filter:blur(12px)}section{min-height:100vh}.one{background:#f4f0e8}.two{background:#14251f}.three{background:#dce9d2}.four{background:#ef8f70}</style></head><body><nav>FROZEN</nav><section class="one"></section><section class="two"></section><section class="three"></section><section class="four"></section></body></html>`,
  );

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(result.exitCode, result.stderr).toBe(0);
    const browser = await launchHeadlessChromium();
    try {
      const page = await browser.newPage();
      const dimensions = await page.evaluate(
        async (source) => {
          const image = new Image();
          image.src = source;
          await image.decode();
          return { width: image.naturalWidth, height: image.naturalHeight };
        },
        `data:image/png;base64,${(result.capture as Buffer).toString("base64")}`,
      );
      expect(dimensions).toEqual({ width: WIDTH, height: CAPTURE_HEIGHT });
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("frozen entry navigation preserves exact percent, delimiter, space, and Unicode path identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-paths-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const entries = [
    { path: "pages/a%2Fb.html", color: [211, 39, 39] as const },
    { path: "pages/literal%25.html", color: [22, 130, 60] as const },
    { path: "pages/double%252F.html", color: [23, 105, 210] as const },
    { path: "pages/query?.html", color: [154, 52, 201] as const },
    { path: "pages/fragment#.html", color: [230, 125, 20] as const },
    { path: "pages/space name.html", color: [25, 145, 150] as const },
    { path: "pages/Україна.html", color: [135, 95, 40] as const },
  ];
  const decoys = [
    { path: "pages/a/b.html", label: "decoded slash collision" },
    { path: "pages/literal%.html", label: "decoded percent collision" },
    { path: "pages/double%2F.html", label: "double decode collision" },
  ];
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());

  try {
    for (const entry of entries) {
      const target = join(artifactRoot, ...entry.path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, solidPage(entry.color, entry.path));
    }
    for (const decoy of decoys) {
      const target = join(artifactRoot, ...decoy.path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, solidPage([8, 8, 8], decoy.label));
    }

    const captures: Buffer[] = new Array(entries.length);
    for (let index = 0; index < entries.length; index += 2) {
      const batch = entries.slice(index, index + 2);
      const results = await Promise.all(
        batch.map((entry, batchIndex) =>
          runCapture(captureScript, artifactRoot, entry.path, join(root, `capture-${index + batchIndex}.png`)),
        ),
      );
      for (const [batchIndex, result] of results.entries()) {
        const entry = batch[batchIndex] as (typeof entries)[number];
        expect(result.exitCode, `${entry.path}: ${result.stderr}`).toBe(0);
        captures[index + batchIndex] = result.capture as Buffer;
      }
    }
    const colors = await sampleCapturePixels(captures, 20);
    expect(colors).toEqual(entries.map((entry) => [...entry.color, 255]));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("capture does not wait for hidden lazy images that the browser will never load", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-hidden-lazy-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeFile(
    join(artifactRoot, "visible.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="green"/></svg>',
  );
  await writeFile(
    join(artifactRoot, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}body{height:1620px;background:green}</style></head><body><img src="visible.svg"><img style="display:none" loading="lazy" src="visible.svg"></body></html>`,
  );
  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.capture?.length).toBeGreaterThan(8);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

async function writeLazyRevealFixture(artifactRoot: string): Promise<void> {
  await writeFile(
    join(artifactRoot, "middle.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="100%" height="100%" fill="rgb(22,130,60)"/></svg>`,
  );
  await writeFile(
    // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- repository-authored static fixture; no runtime or user value enters this HTML.
    join(artifactRoot, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}.frame{height:100vh}.first{background:rgb(211,39,39)}.middle,.last{background:white}.middle img{display:block;width:100%;height:100%;object-fit:cover}</style></head><body><section class="frame first"></section><section class="frame middle"><img id="lazy" loading="lazy"></section><section id="last" class="frame last"></section><script>let middleScheduled=false;let lastScheduled=false;addEventListener("scroll",()=>{if(scrollY>=400&&!middleScheduled){middleScheduled=true;setTimeout(()=>{document.querySelector("#lazy").src="middle.svg"},220)}if(scrollY>=900&&!lastScheduled){lastScheduled=true;setTimeout(()=>{document.querySelector("#last").style.background="rgb(23,105,210)"},220)}})</script></body></html>`,
  );
}

test("capture waits for delayed local lazy images and scroll reveals before freezing the page", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-lazy-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeLazyRevealFixture(artifactRoot);

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(result.exitCode, result.stderr).toBe(0);
    const colors = await sampleCapturePixels([result.capture as Buffer], 20, [20, 560, 1100]);
    expect(colors).toEqual([
      [211, 39, 39, 255],
      [22, 130, 60, 255],
      [23, 105, 210, 255],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("a slow browser still settles a scroll that loads lazy content, because no settle round shares one deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-slow-host-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  // Delaying every page.evaluate by 150ms models a loaded runner deterministically: the scroll that
  // loads the image needs two settle rounds, and together they cannot fit one 3s deadline.
  const pageCreation = "const page = await context.newPage();";
  const source = buildGalleryCoverCaptureScriptSource();
  expect(source).toContain(pageCreation);
  await mkdir(artifactRoot);
  await writeFile(
    captureScript,
    source.replace(
      pageCreation,
      `${pageCreation} const evaluateNow = page.evaluate.bind(page); page.evaluate = async (...args) => { await delay(150); return evaluateNow(...args); };`,
    ),
  );
  await writeLazyRevealFixture(artifactRoot);

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(result.exitCode, result.stderr).toBe(0);
    const colors = await sampleCapturePixels([result.capture as Buffer], 20, [560]);
    expect(colors).toEqual([[22, 130, 60, 255]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a static page still captures when every browser call is slow but progressing", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-starved-host-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  // 600ms per page.evaluate models a starved preflight host: four calls plus the capture's own 1s of quiet
  // windows cannot share one 3s deadline, but each call fits its own.
  const pageCreation = "const page = await context.newPage();";
  const source = buildGalleryCoverCaptureScriptSource();
  expect(source).toContain(pageCreation);
  await mkdir(artifactRoot);
  await writeFile(
    captureScript,
    source.replace(
      pageCreation,
      `${pageCreation} const evaluateNow = page.evaluate.bind(page); page.evaluate = async (...args) => { await delay(600); return evaluateNow(...args); };`,
    ),
  );
  await writeFile(join(artifactRoot, "index.html"), solidPage([25, 145, 150], "static"));

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath, 50_000);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await sampleCapturePixels([result.capture as Buffer], 20)).toEqual([[25, 145, 150, 255]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a browser call that never returns fails the capture a full deadline after it started", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-stalled-call-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const stallMarker = join(root, "stalled-at");
  const timeoutMarker = join(root, "timed-out-at");
  // Stall the round's second image-decode call, which starts after 1.4s of the round's own quiet windows. A
  // deadline shared by the whole round fires under 2s after the stall; a per-call deadline fires at 3s.
  const pageCreation = "const page = await context.newPage();";
  const source = buildGalleryCoverCaptureScriptSource();
  expect(source).toContain(pageCreation);
  await mkdir(artifactRoot);
  await writeFile(
    captureScript,
    source.replace(
      pageCreation,
      `${pageCreation} const evaluateNow = page.evaluate.bind(page); let decodeCalls = 0; page.evaluate = async (...args) => { if (String(args[0]).includes("relevantImages") && ++decodeCalls === 2) { await writeFile(${JSON.stringify(stallMarker)}, String(Date.now())); return new Promise(() => {}); } return evaluateNow(...args); }; const closeNow = page.close.bind(page); page.close = async (...args) => { await writeFile(${JSON.stringify(timeoutMarker)}, String(Date.now())); return closeNow(...args); };`,
    ),
  );
  await writeFile(join(artifactRoot, "index.html"), solidPage([25, 145, 150], "static"));

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", join(root, "capture.png"));
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:render_stability\n`);
    const stalledFor = Number(await readFile(timeoutMarker, "utf8")) - Number(await readFile(stallMarker, "utf8"));
    expect(stalledFor).toBeGreaterThanOrEqual(2_900);
    expect(stalledFor).toBeLessThan(6_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("capture settles delayed local work triggered by the final return to top", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-top-reset-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  const capturePath = join(root, "capture.png");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeFile(
    join(artifactRoot, "settled-top.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="100%" height="100%" fill="rgb(154,52,201)"/></svg>`,
  );
  await writeFile(
    // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- repository-authored static fixture; no runtime or user value enters this HTML.
    join(artifactRoot, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}.frame{height:100vh}.first{position:relative;background:rgb(211,39,39)}.first img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.middle{background:rgb(22,130,60)}.last{background:rgb(23,105,210)}</style></head><body><section class="frame first"><img id="settled-top"></section><section class="frame middle"></section><section class="frame last"></section><script>let visitedBottom=false;let resetScheduled=false;addEventListener("scroll",()=>{if(scrollY>=900)visitedBottom=true;if(visitedBottom&&scrollY===0&&!resetScheduled){resetScheduled=true;requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(()=>{document.querySelector("#settled-top").src="settled-top.svg"},220)))}})</script></body></html>`,
  );

  try {
    const result = await runCapture(captureScript, artifactRoot, "index.html", capturePath);
    expect(result.exitCode, result.stderr).toBe(0);
    const colors = await sampleCapturePixels([result.capture as Buffer], 20);
    expect(colors).toEqual([[154, 52, 201, 255]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("capture terminates a non-yielding scroll page with a sanitized readiness failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-cover-hang-"));
  const artifactRoot = join(root, "artifact");
  const captureScript = join(root, "capture.ts");
  await mkdir(artifactRoot);
  await writeFile(captureScript, buildGalleryCoverCaptureScriptSource());
  await writeFile(
    // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- repository-authored static fixture; no runtime or user value enters this HTML.
    join(artifactRoot, "index.html"),
    `<!doctype html><html><body style="margin:0;height:1620px">VERY_PRIVATE_MARKER<script>addEventListener("scroll",()=>{if(scrollY>=500){while(true){}}})</script></body></html>`,
  );

  try {
    // Two bounds, and the GAP between them is the assertion. The capture must
    // stop itself (its own `CAPTURE_OPERATION_DEADLINE_MS` is 3s per operation);
    // `runCapture`'s timeout is only a backstop `child.kill()` so a genuinely
    // wedged process cannot hang the suite. Asserting well under the backstop is
    // what proves the capture's own guard fired rather than the test's.
    //
    // Both numbers were raised from 10s/8s: on a loaded CI runner this failed at
    // 8279ms and 9343ms — the guard DID fire, just slowly, because the box was
    // starved. A 2s margin could not survive that, and a timing test that is
    // wrong under load blocks unrelated PRs. The margin, not the absolute
    // number, is what has meaning, so both move together and it widens to 6s.
    const result = await runCapture(captureScript, artifactRoot, "index.html", join(root, "capture.png"), 20_000);
    expect(result.exitCode).not.toBe(0);
    expect(result.elapsedMs).toBeLessThan(14_000);
    expect(result.stderr).toBe(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:render_stability\n`);
    expect(result.stderr).not.toContain("VERY_PRIVATE_MARKER");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);

async function sampleCapturePixels(captures: readonly Buffer[], x: number, yCoordinates: readonly number[] = [20]) {
  const browser = await launchHeadlessChromium();
  try {
    const page = await browser.newPage();
    try {
      return await page.evaluate(
        async ({ sources, sampleX, sampleYs }) => {
          const colors: number[][] = [];
          for (const source of sources) {
            const image = new Image();
            image.src = source;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) throw new Error("2D canvas unavailable");
            context.drawImage(image, 0, 0);
            for (const sampleY of sampleYs) colors.push([...context.getImageData(sampleX, sampleY, 1, 1).data]);
          }
          return colors;
        },
        {
          sources: captures.map((capture) => `data:image/png;base64,${capture.toString("base64")}`),
          sampleX: x,
          sampleYs: yCoordinates,
        },
      );
    } finally {
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

function colorDistance(left: FramePixels, right: FramePixels): number {
  return Math.hypot(...left.average.map((channel, index) => channel - (right.average[index] ?? 0)));
}

test("visible local video must decode before capture while hidden unloaded video cannot block", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-video-decode-"));
  const script = join(root, "capture.ts");
  await writeFile(script, buildGalleryCoverCaptureScriptSource());
  try {
    await writeFile(join(root, "broken.mp4"), "not a video");
    await writeFile(
      join(root, "index.html"),
      '<video src="broken.mp4" preload="none" style="width:960px;height:540px"></video>',
    );
    const broken = await runCapture(script, root, "index.html", join(root, "broken.png"));
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr).toContain(`${GALLERY_CAPTURE_FAILURE_SENTINEL}:render_stability`);
    await writeFile(
      join(root, "index.html"),
      '<video src="broken.mp4" preload="none" style="display:none"></video><h1>Visible page</h1>',
    );
    expect((await runCapture(script, root, "index.html", join(root, "hidden.png"))).exitCode).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("capture decodes a visible preload-none local video into actual green pixels", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-video-frame-"));
  try {
    const video = join(root, "green.mp4");
    // One real 16x16 H264 green frame; fixture creation does not require a
    // system FFmpeg installation on every Chromium test runner.
    await writeFile(video, await readFile(join(import.meta.dir, "fixtures", "green-frame.mp4")));
    const script = join(root, "capture.ts");
    await writeFile(script, buildGalleryCoverCaptureScriptSource());
    await writeFile(
      join(root, "index.html"),
      '<style>html,body{margin:0}</style><video src="green.mp4" preload="none" style="width:960px;height:540px"></video>',
    );
    const result = await runCapture(script, root, "index.html", join(root, "capture.png"));
    expect(result.exitCode, result.stderr).toBe(0);
    const browser = await launchHeadlessChromium();
    try {
      const page = await browser.newPage();
      const pixel = await page.evaluate(
        async (url) => {
          const image = new Image();
          image.src = url;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = 960;
          canvas.height = 540;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("2D canvas unavailable");
          context.drawImage(image, 0, 0);
          return [...context.getImageData(480, 270, 1, 1).data];
        },
        `data:image/png;base64,${result.capture?.toString("base64")}`,
      );
      expect(pixel[1]).toBeGreaterThan(200);
      expect(pixel[0]).toBeLessThan(20);
      expect(pixel[2]).toBeLessThan(20);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
