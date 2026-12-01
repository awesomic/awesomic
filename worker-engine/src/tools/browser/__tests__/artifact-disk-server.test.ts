import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_PROVIDER_STATE_ROOT } from "@/agent/providers/provider-state-paths.ts";
import { galleryFrozenContentDir } from "@/gallery-publish/config.ts";
import { createArtifactDiskServer } from "../artifact-disk-server.ts";

const RUN_ID = "00000000-0000-4000-8000-000000000a01";
const GALLERY_ITEM_ID = "00000000-0000-4000-8000-000000000a02";
const DIGEST = "e".repeat(64);
const ORIGIN = "http://127.0.0.1:3000";

let root = "";
let serve: ReturnType<typeof createArtifactDiskServer>;

const read = async (path: string, method = "GET") => {
  const res = await serve(`${ORIGIN}/artifacts/${path}`, method);
  return { status: res.status, text: res.body.toString("utf8"), headers: res.headers };
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "artifact-disk-server-")));
  const artifacts = join(root, "artifacts");
  const run = join(artifacts, RUN_ID);
  await mkdir(join(run, "ui_design"), { recursive: true });
  await writeFile(join(run, "ui_design", "index.html"), "<h1>run</h1>");
  await writeFile(join(run, "ui_design", "Logo.SVG"), "<svg/>");
  await writeFile(join(run, "ui_design", "big.bin"), Buffer.alloc(17 * 1024 * 1024));
  await mkdir(join(run, "ui_design_presentations_p_slide_01"), { recursive: true });
  await writeFile(join(artifacts, "outside.txt"), "outside");
  await symlink(join(artifacts, "outside.txt"), join(run, "ui_design", "escape.txt"));
  await mkdir(join(run, LEGACY_PROVIDER_STATE_ROOT), { recursive: true });
  await writeFile(join(run, LEGACY_PROVIDER_STATE_ROOT, "auth.json"), "private-state");
  await link(join(artifacts, "outside.txt"), join(run, "ui_design", "hard.txt"));

  const publishRoot = join(root, "gallery-publish");
  const content = galleryFrozenContentDir(publishRoot, GALLERY_ITEM_ID, DIGEST);
  await mkdir(content, { recursive: true });
  await writeFile(join(content, "index.html"), "<h1>frozen</h1>");
  await symlink(join(artifacts, "outside.txt"), join(content, "escape.txt"));
  serve = createArtifactDiskServer({ artifactsDir: artifacts, galleryPublishRoot: publishRoot });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("createArtifactDiskServer", () => {
  test("serves a run file with the route's sandbox headers, and nothing for HEAD", async () => {
    const got = await read(`${RUN_ID}/ui_design/index.html`);
    expect(got.status).toBe(200);
    expect(got.text).toBe("<h1>run</h1>");
    expect(got.headers["content-security-policy"]).toContain("sandbox");
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    expect((await read(`${RUN_ID}/ui_design/index.html`, "HEAD")).text).toBe("");
  });

  test("types an upper-case extension like the route does", async () => {
    expect((await read(`${RUN_ID}/ui_design/Logo.SVG`)).headers["content-type"]).toContain("image/svg+xml");
  });

  test("refuses traversal, an escaping link, a hard link, platform state and a folder", async () => {
    const refused = [
      `${RUN_ID}/ui_design/../../outside.txt`,
      `${RUN_ID}/ui_design/%2e%2e/%2e%2e/outside.txt`,
      `${RUN_ID}/ui_design/escape.txt`,
      `${RUN_ID}/ui_design/hard.txt`,
      `${LEGACY_PROVIDER_STATE_ROOT}/auth.json`,
      `${RUN_ID}/${LEGACY_PROVIDER_STATE_ROOT}/auth.json`,
      `${RUN_ID}/ui_design`,
      "outside.txt",
    ];
    for (const path of refused) {
      const got = await read(path);
      expect({
        path,
        ok: got.status === 200,
        leaked: got.text.includes("outside") || got.text.includes("private"),
      }).toEqual({
        path,
        ok: false,
        leaked: false,
      });
    }
  });

  test("refuses a file over the size cap, and a URL outside /artifacts/", async () => {
    await expect(read(`${RUN_ID}/ui_design/big.bin`)).rejects.toThrow("size limit");
    expect((await serve(`${ORIGIN}/agent/sessions/x/files/a.png`, "GET")).status).toBe(404);
  });

  test("answers a missing deck-tokens.css with the empty rule set the route sends", async () => {
    const got = await read(`${RUN_ID}/deck-tokens.css`);
    expect(got.status).toBe(200);
    expect(got.text).toBe(":root {}\n");
    expect((await read(`${RUN_ID}/other.css`)).status).toBe(404);
  });

  test("serves a frozen gallery copy's file and refuses its escaping link and path tricks", async () => {
    const base = `gallery/${GALLERY_ITEM_ID}/bundles/${DIGEST}/content`;
    expect((await read(`${base}/index.html`)).text).toBe("<h1>frozen</h1>");
    expect((await read(`${base}/escape.txt`)).status).toBe(404);
    expect((await read(`${base}/../state.json`)).status).toBe(404);
    expect((await read(`gallery/${GALLERY_ITEM_ID}/state.json`)).status).toBe(404);
    expect((await read(`gallery/${GALLERY_ITEM_ID}.jpg`)).status).toBe(404);
  });
});
