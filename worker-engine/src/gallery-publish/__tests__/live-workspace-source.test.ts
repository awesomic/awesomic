import { describe, expect, test } from "bun:test";
import { SHARED_PAGES_WALK_MAX_BYTES, SHARED_PAGES_WALK_MAX_FILES } from "@/api/routes/agent-cwd-page-shares.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";
import { runGalleryPreflight } from "../preflight.ts";
import { createLiveWorkspaceGalleryPreflightSource } from "../session-source.ts";

function fakeMachine(files: Record<string, Uint8Array | string>) {
  const calls: string[] = [];
  const read = async (path: string) => {
    calls.push(path);
    const content = files[path];
    if (content === undefined) throw new NotFoundError("file", path);
    return typeof content === "string" ? new TextEncoder().encode(content) : content;
  };
  return { calls, read };
}

describe("live workspace preflight source", () => {
  test("reads each file from the machine once, however often the walk asks", async () => {
    const machine = fakeMachine({
      "index.html": '<link rel="stylesheet" href="a.css"><img src="b.png">',
      "a.css": "",
      "b.png": "x",
    });
    const result = await runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html");

    expect(result.ok).toBe(true);
    expect([...machine.calls].sort()).toEqual(["a.css", "b.png", "index.html"]);
  });

  test("a missing dependency is reported, not thrown", async () => {
    const machine = fakeMachine({ "index.html": '<img src="gone.png">' });
    const result = await runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html");

    expect(result.ok).toBe(false);
  });

  test("refuses a present file of a type the submission can't carry, as the submission will", async () => {
    const machine = fakeMachine({
      "index.html": '<link rel="manifest" href="app.webmanifest"><link rel="preload" href="data.json" as="fetch">',
      "app.webmanifest": "{}",
      "data.json": "{}",
    });
    const result = await runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html");

    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: "index.html", ref: "data.json" }],
    });
  });

  test("a script hint naming a type the submission can't carry is not carried and never rejects", async () => {
    const machine = fakeMachine({
      "index.html": '<script src="app.js"></script>',
      "app.js": 'fetch("scene.glb"); fetch("photo.tif");',
      "scene.glb": "glTF",
      "photo.tif": "tiff",
    });
    const result = await runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html");

    expect(result).toEqual({ ok: true, files: ["app.js", "index.html", "scene.glb"] });
  });

  test("stops at the shared-page file limit", async () => {
    const refs = Array.from({ length: SHARED_PAGES_WALK_MAX_FILES + 5 }, (_, i) => `<img src="a${i}.png">`).join("");
    const files: Record<string, string> = { "index.html": refs };
    for (let i = 0; i < SHARED_PAGES_WALK_MAX_FILES + 5; i++) files[`a${i}.png`] = "x";
    const machine = fakeMachine(files);

    await expect(
      runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html"),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(machine.calls.length).toBeLessThanOrEqual(SHARED_PAGES_WALK_MAX_FILES);
  });

  test("stops at the shared-page byte limit", async () => {
    const big = new Uint8Array(Math.ceil(SHARED_PAGES_WALK_MAX_BYTES / 2) + 1);
    const machine = fakeMachine({
      "index.html": '<video src="a.mp4"></video><video src="b.mp4"></video>',
      "a.mp4": big,
      "b.mp4": big,
    });

    await expect(
      runGalleryPreflight(createLiveWorkspaceGalleryPreflightSource(machine.read), "index.html"),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
