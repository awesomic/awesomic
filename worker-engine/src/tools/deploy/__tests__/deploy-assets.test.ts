import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyReferencedAssets } from "../deploy-assets.ts";

async function makeDirs(): Promise<{ from: string; to: string }> {
  return {
    from: await mkdtemp(join(tmpdir(), "deploy-assets-from-")),
    to: await mkdtemp(join(tmpdir(), "deploy-assets-to-")),
  };
}

describe("copyReferencedAssets", () => {
  test("copies an asset referenced with a percent-encoded name", async () => {
    // `copyReferencedAssets` skips missing sources by design, so an undecoded
    // ref fails *silently*: the deploy dir ships without the image and nothing
    // is reported. That is why this case needs its own guard.
    const { from, to } = await makeDirs();
    await Bun.write(join(from, "hero shot.png"), "pngbytes");

    const copied = await copyReferencedAssets(`<img src="hero%20shot.png">`, from, to);

    expect(copied).toEqual(["hero shot.png"]);
    expect(await Bun.file(join(to, "hero shot.png")).exists()).toBe(true);
  });

  test("copies plainly-named assets and preserves relative paths", async () => {
    const { from, to } = await makeDirs();
    await Bun.write(join(from, "images/bg.png"), "pngbytes");
    await Bun.write(join(from, "assets/app.css"), "body{}");

    const copied = await copyReferencedAssets(
      `<link rel="stylesheet" href="assets/app.css"><img src="images/bg.png">`,
      from,
      to,
    );

    expect(copied.sort()).toEqual(["assets/app.css", "images/bg.png"]);
    expect(await Bun.file(join(to, "images/bg.png")).exists()).toBe(true);
  });

  test("still skips a referenced asset that was never produced", async () => {
    const { from, to } = await makeDirs();

    expect(await copyReferencedAssets(`<img src="never-made.png">`, from, to)).toEqual([]);
  });

  test("returns nothing when there is no source directory", async () => {
    const { to } = await makeDirs();

    expect(await copyReferencedAssets(`<img src="hero.png">`, null, to)).toEqual([]);
  });
});
