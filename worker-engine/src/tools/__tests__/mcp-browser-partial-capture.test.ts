// The real browser MCP server, spawned over stdio the way a provider CLI spawns it,
// capturing real pages in real Chromium. Proves what the agent gets back from
// screenshot_page when a page is too slow or stuck for the full capture (one
// chat got only "lazy-load scroll pass exceeded its 25000ms host deadline"):
//   - a page whose frames are slow but which keeps yielding finishes the full capture;
//   - a page that never yields is still terminated, and the agent gets the first
//     screen it rendered plus a note saying what may be missing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BROWSER_ENTRYPOINT = new URL("../mcp-browser.ts", import.meta.url).pathname;
const SECTION = (label: string) => `<section style="height:900px;border-bottom:4px solid #333">${label}</section>`;

/** A scroll handler that blocks the main thread forever once the pass scrolls. */
const NEVER_YIELDS_HTML = `<!doctype html><body style="margin:0;font:24px sans-serif">
${SECTION("<h1>Hero rendered before scroll</h1>")}${SECTION("Two")}${SECTION("Three")}
<script>let scrolls = 0; addEventListener("scroll", () => { if (++scrolls > 2) { while (true) {} } });</script></body>`;

/**
 * A tall page whose every frame costs ~400ms of main thread (what a heavy WebGL
 * scene costs in the GPU-less capture Chromium). It keeps yielding, but the
 * step-counted pass needed far longer than its budget and hit the host deadline.
 */
const SLOW_FRAMES_HTML = `<!doctype html><body style="margin:0;font:24px sans-serif">
${Array.from({ length: 40 }, (_, i) => SECTION(`Section ${i}`)).join("")}
<script>function frame() { const end = performance.now() + 400; while (performance.now() < end) {} requestAnimationFrame(frame); }
requestAnimationFrame(frame);</script></body>`;

let workspace: string;
let client: Client;

type ToolContent = Array<{ type: string; text?: string; data?: string }>;

function jpegSize(base64: string): { width: number; height: number } | null {
  const bytes = Buffer.from(base64, "base64");
  for (let i = 2; i < bytes.length - 9; i += 1) {
    if (bytes[i] === 0xff && (bytes[i + 1] === 0xc0 || bytes[i + 1] === 0xc2)) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
  }
  return null;
}

async function screenshot(filePath: string) {
  const result = await client.callTool({ name: "screenshot_page", arguments: { file_path: filePath } }, undefined, {
    timeout: 120_000,
  });
  const content = result.content as ToolContent;
  const image = content.find((part) => part.type === "image");
  const text = content.find((part) => part.type === "text")?.text ?? "";
  return {
    isError: result.isError ?? false,
    image: image?.data ? jpegSize(image.data) : null,
    body: JSON.parse(text) as { landing_quality_receipt?: unknown; capture_note?: string; error?: string },
  };
}

beforeAll(async () => {
  workspace = mkdtempSync(join(tmpdir(), "mcp-browser-partial-"));
  writeFileSync(join(workspace, "never-yields.html"), NEVER_YIELDS_HTML);
  writeFileSync(join(workspace, "slow-frames.html"), SLOW_FRAMES_HTML);
  writeFileSync(join(workspace, "plain.html"), "<!doctype html><h1>Plain page</h1>");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    SOMIC_TASK_CWD: workspace,
  };
  // The browser selection `playwright-launch.ts` reads; CI points it at its tool cache.
  for (const key of ["PLAYWRIGHT_BROWSERS_PATH", "CHROMIUM_PATH"] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  client = new Client({ name: "mcp-browser-partial-capture-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [BROWSER_ENTRYPOINT], env, stderr: "pipe" }),
  );
});

afterAll(async () => {
  await client?.close().catch(() => undefined);
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

describe("screenshot_page on a page that is slow or never yields", () => {
  test("slow frames finish the full capture; a stuck page returns its first screen with a note and is terminated", async () => {
    const [stuck, slow] = await Promise.all([screenshot("never-yields.html"), screenshot("slow-frames.html")]);

    expect(slow.isError).toBe(false);
    expect(slow.body.error).toBeUndefined();
    expect(slow.body.capture_note).toBeUndefined();
    expect(slow.body.landing_quality_receipt).toBeDefined();
    expect(slow.image).not.toBeNull();

    expect(stuck.isError).toBe(false);
    expect(stuck.body.error).toBeUndefined();
    expect(stuck.image).toEqual({ width: 1280, height: 800 });
    expect(stuck.body.landing_quality_receipt).toBeDefined();
    expect(stuck.body.capture_note).toContain("first screen as it rendered on load");
    expect(stuck.body.capture_note).toContain("lazy-load scroll pass and was terminated after 25000ms");

    // The wedged renderer was terminated: the shared browser still captures the next page.
    const startedAt = Date.now();
    const next = await screenshot("plain.html");
    expect(next.isError).toBe(false);
    expect(next.body.capture_note).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(15_000);
  }, 120_000);
});
