import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InlinedImagesTooLargeError,
  inlineSlideImages,
  newBudgetCounter,
  readConfinedImage,
} from "../inline-slide-images.ts";
import type { SlideSpec } from "../pptx-sidecar-client.ts";

let phaseDir: string;

beforeEach(async () => {
  phaseDir = await mkdtemp(join(tmpdir(), "inline-images-"));
  await mkdir(join(phaseDir, "images"), { recursive: true });
});

afterEach(async () => {
  await rm(phaseDir, { recursive: true, force: true });
});

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const text = (content = "x"): SlideSpec["elements"][number] =>
  ({ type: "text", x: 0, y: 0, width: 100, height: 50, content }) as SlideSpec["elements"][number];

const image = (src: string): SlideSpec["elements"][number] =>
  ({ type: "image", x: 0, y: 0, width: 100, height: 100, src }) as SlideSpec["elements"][number];

const baseSpec = (elements: SlideSpec["elements"]): SlideSpec => ({
  width: 1920,
  height: 1080,
  elements,
});

describe("inlineSlideImages", () => {
  test("non-image elements pass through unchanged", async () => {
    const spec = baseSpec([text("hello")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect(result.elements).toEqual(spec.elements);
  });

  test("image with data: src passes through unchanged", async () => {
    const spec = baseSpec([image("data:image/png;base64,abc")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect((result.elements[0] as { src: string }).src).toBe("data:image/png;base64,abc");
  });

  test("image with http(s) src passes through unchanged", async () => {
    const spec = baseSpec([image("https://example.com/foo.png")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect((result.elements[0] as { src: string }).src).toBe("https://example.com/foo.png");
  });

  test("image with relative src is read from phaseDir and inlined as data URL", async () => {
    await writeFile(join(phaseDir, "images", "hero.png"), PNG_BYTES);
    const spec = baseSpec([image("images/hero.png")]);
    const result = await inlineSlideImages(spec, phaseDir);
    const out = result.elements[0] as { src: string };
    expect(out.src.startsWith("data:image/png;base64,")).toBe(true);
    // Round-trip: decoded base64 should match original bytes.
    const b64 = out.src.replace("data:image/png;base64,", "");
    expect(Buffer.from(b64, "base64").equals(PNG_BYTES)).toBe(true);
  });

  test("MIME type derived from extension", async () => {
    await writeFile(join(phaseDir, "images", "p.jpg"), PNG_BYTES);
    await writeFile(join(phaseDir, "images", "p.svg"), "<svg/>");
    const spec = baseSpec([image("images/p.jpg"), image("images/p.svg")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect((result.elements[0] as { src: string }).src.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect((result.elements[1] as { src: string }).src.startsWith("data:image/svg+xml;base64,")).toBe(true);
  });

  test("image with missing file is dropped (fail-soft)", async () => {
    const spec = baseSpec([text("a"), image("images/missing.png"), text("b")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect(result.elements).toHaveLength(2);
    expect((result.elements[0] as { type: string }).type).toBe("text");
    expect((result.elements[1] as { type: string }).type).toBe("text");
  });

  test("image with empty src is dropped", async () => {
    const spec = baseSpec([image("")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect(result.elements).toHaveLength(0);
  });

  test("path-traversal src is dropped (security)", async () => {
    await writeFile(join(phaseDir, "..", "secret.png"), PNG_BYTES).catch(() => {});
    const spec = baseSpec([image("../secret.png")]);
    const result = await inlineSlideImages(spec, phaseDir);
    expect(result.elements).toHaveLength(0);
  });

  test("prefix-bypass src is dropped (sibling dir sharing root prefix)", async () => {
    // phaseDir = /tmp/inline-images-XYZ. A sibling dir
    // `inline-images-XYZ-secret` would share the prefix; a relative src
    // pointing at it must NOT pass the containment check.
    const siblingDir = `${phaseDir}-secret`;
    await mkdir(siblingDir, { recursive: true }).catch(() => {});
    await writeFile(join(siblingDir, "leak.png"), PNG_BYTES).catch(() => {});
    try {
      const spec = baseSpec([image(`../${siblingDir.split("/").pop()}/leak.png`)]);
      const result = await inlineSlideImages(spec, phaseDir);
      expect(result.elements).toHaveLength(0);
    } finally {
      await rm(siblingDir, { recursive: true, force: true });
    }
  });

  test("preserves spec width/height/backgroundColor", async () => {
    const spec: SlideSpec = {
      width: 1080,
      height: 1920,
      backgroundColor: "#0B0F19",
      elements: [text("a")],
    };
    const result = await inlineSlideImages(spec, phaseDir);
    expect(result.width).toBe(1080);
    expect(result.height).toBe(1920);
    expect(result.backgroundColor).toBe("#0B0F19");
  });

  test("budget overflow throws InlinedImagesTooLargeError (export 413)", async () => {
    // Write a 6MB image — over the 5MB per-image cap, so the per-image
    // guard kicks in (image dropped) before the budget grows. Then write
    // a 1KB image and force the budget low enough that two slides exceed.
    const smallBytes = Buffer.alloc(1024, 0x42);
    await writeFile(join(phaseDir, "images", "tiny.png"), smallBytes);
    const spec = baseSpec([image("images/tiny.png")]);

    // Pre-load the budget counter near the cap so even one tiny image
    // tips it over. Mirrors the deck-wide cumulative behaviour.
    const budget = newBudgetCounter();
    budget.totalBytes = 40 * 1024 * 1024 - 100; // within 100 bytes of cap
    await expect(inlineSlideImages(spec, phaseDir, budget)).rejects.toBeInstanceOf(InlinedImagesTooLargeError);
  });

  test("per-image cap drops a single oversize image without failing the deck", async () => {
    // 6MB image — one byte over the 5MB per-image cap.
    const oversizeBytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0x42);
    await writeFile(join(phaseDir, "images", "huge.png"), oversizeBytes);
    const spec = baseSpec([text("a"), image("images/huge.png"), text("b")]);
    const result = await inlineSlideImages(spec, phaseDir);
    // Image dropped; text elements survive.
    expect(result.elements).toHaveLength(2);
    expect((result.elements[0] as { type: string }).type).toBe("text");
    expect((result.elements[1] as { type: string }).type).toBe("text");
  });

  test("budget shared across slides — sums the deck total", async () => {
    // 1MB per image; budget caps at ~3.5MB so the third overflows.
    const mb = Buffer.alloc(1 * 1024 * 1024, 0x42);
    await writeFile(join(phaseDir, "images", "a.png"), mb);
    const budget = newBudgetCounter();
    budget.totalBytes = 40 * 1024 * 1024 - 1.5 * 1024 * 1024; // ~38.5MB used
    const spec = baseSpec([image("images/a.png")]);
    // First call: within budget (uses ~1.4MB base64).
    await inlineSlideImages(spec, phaseDir, budget);
    // Second call: budget tips over.
    await expect(inlineSlideImages(spec, phaseDir, budget)).rejects.toBeInstanceOf(InlinedImagesTooLargeError);
  });
});

describe("readConfinedImage", () => {
  test("reads a same-run image with bytes and mime", async () => {
    await writeFile(join(phaseDir, "images", "a.png"), PNG_BYTES);
    const got = await readConfinedImage(phaseDir, "images/a.png");
    expect(got?.mime).toBe("image/png");
    expect(got?.bytes.equals(PNG_BYTES)).toBe(true);
  });

  test("reads a same-run image named with `./` or a doubled slash", async () => {
    await writeFile(join(phaseDir, "images", "a.png"), PNG_BYTES);
    expect((await readConfinedImage(phaseDir, "./images/a.png"))?.bytes.equals(PNG_BYTES)).toBe(true);
    expect((await readConfinedImage(phaseDir, "images//./a.png"))?.bytes.equals(PNG_BYTES)).toBe(true);
    expect(await readConfinedImage(phaseDir, "./../images/a.png")).toBeNull();
  });

  test("refuses traversal into a sibling run and absolute paths", async () => {
    const runA = join(phaseDir, "run-a");
    const runB = join(phaseDir, "run-b");
    await mkdir(runA, { recursive: true });
    await mkdir(runB, { recursive: true });
    await writeFile(join(runB, "x.png"), PNG_BYTES);
    expect(await readConfinedImage(runA, "../run-b/x.png")).toBeNull();
    expect(await readConfinedImage(runA, join(runB, "x.png"))).toBeNull();
    expect(await readConfinedImage(runA, "")).toBeNull();
    expect(await readConfinedImage(runA, "x\0.png")).toBeNull();
  });

  test("refuses a symlink pointing outside the root", async () => {
    const runA = join(phaseDir, "run-a");
    const runB = join(phaseDir, "run-b");
    await mkdir(runA, { recursive: true });
    await mkdir(runB, { recursive: true });
    await writeFile(join(runB, "x.png"), PNG_BYTES);
    await symlink(join(runB, "x.png"), join(runA, "link.png"));
    await symlink(runB, join(runA, "linkdir"));
    expect(await readConfinedImage(runA, "link.png")).toBeNull();
    expect(await readConfinedImage(runA, "linkdir/x.png")).toBeNull();
  });

  test("refuses a hard link to another run's file", async () => {
    const runA = join(phaseDir, "run-a");
    const runB = join(phaseDir, "run-b");
    await mkdir(runA, { recursive: true });
    await mkdir(runB, { recursive: true });
    await writeFile(join(runB, "x.png"), PNG_BYTES);
    await link(join(runB, "x.png"), join(runA, "hard.png"));
    expect(await readConfinedImage(runA, "hard.png")).toBeNull();
  });

  test("refuses a file over 5 MiB", async () => {
    await writeFile(join(phaseDir, "big.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
    expect(await readConfinedImage(phaseDir, "big.png")).toBeNull();
  });
});
