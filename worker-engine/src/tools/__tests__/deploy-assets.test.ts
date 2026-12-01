/**
 * Tests for deploy asset extraction + copy.
 *
 * Root cause this protects (P1 deploy image delivery): a deploy dir that only
 * contains index.html but not the referenced `images/` renders broken images.
 * extractLocalAssetRefs finds the local refs; copyReferencedAssets mirrors them
 * into the deploy dir preserving the relative path so `./images/*` resolves.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { copyReferencedAssets, extractLocalAssetRefs } from "../deploy/deploy-assets.ts";

describe("extractLocalAssetRefs", () => {
  test("finds img src refs and strips leading ./", () => {
    const html = '<img src="images/hero.png"><img src="./images/logo.svg">';
    expect(extractLocalAssetRefs(html)).toEqual(["images/hero.png", "images/logo.svg"]);
  });

  test("excludes remote, data, anchor, scheme and absolute refs", () => {
    const html = [
      '<img src="https://cdn.example.com/a.png">',
      '<img src="//cdn.example.com/b.png">',
      '<img src="data:image/png;base64,AAAA">',
      '<a href="#section">x</a>',
      '<a href="mailto:hi@x.com">m</a>',
      '<a href="tel:+1">t</a>',
      '<img src="/absolute/c.png">',
    ].join("");
    expect(extractLocalAssetRefs(html)).toEqual([]);
  });

  test("excludes path-traversal refs", () => {
    expect(extractLocalAssetRefs('<img src="../secrets/key.png">')).toEqual([]);
    expect(extractLocalAssetRefs('<img src="images/../../etc/passwd">')).toEqual([]);
  });

  test("excludes sibling html pages but keeps css/js assets via href", () => {
    const html = '<a href="about.html">about</a><link href="styles.css"><script src="app.js"></script>';
    expect(extractLocalAssetRefs(html)).toEqual(["styles.css", "app.js"]);
  });

  test("parses srcset taking each candidate url", () => {
    const html = '<img srcset="images/a.png 1x, images/b.png 2x">';
    expect(extractLocalAssetRefs(html)).toEqual(["images/a.png", "images/b.png"]);
  });

  test("parses url() in inline/style css and poster", () => {
    const html = `<div style="background:url('images/bg.jpg')"></div><video poster="videos/cover.png"></video>`;
    // Scan order is attributes (poster) first, then url() — both are captured.
    expect(extractLocalAssetRefs(html).sort()).toEqual(["images/bg.jpg", "videos/cover.png"]);
  });

  test("strips query and hash before resolving the file", () => {
    expect(extractLocalAssetRefs('<img src="images/hero.png?v=2#x">')).toEqual(["images/hero.png"]);
  });

  test("dedups repeated refs", () => {
    const html = '<img src="images/hero.png"><img src="images/hero.png">';
    expect(extractLocalAssetRefs(html)).toEqual(["images/hero.png"]);
  });
});

describe("copyReferencedAssets", () => {
  const TMP = join(import.meta.dir, "..", "..", "..", "artifacts", "test-deploy-assets");
  const fromDir = join(TMP, "workspace");
  const toDir = join(TMP, "deploy");

  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    mkdirSync(join(fromDir, "images"), { recursive: true });
    mkdirSync(toDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  test("copies a referenced image into the deploy dir preserving relative path", async () => {
    await Bun.write(join(fromDir, "images", "hero.png"), "PNGBYTES");
    const html = '<img src="images/hero.png">';

    const copied = await copyReferencedAssets(html, fromDir, toDir);

    expect(copied).toEqual(["images/hero.png"]);
    expect(await Bun.file(join(toDir, "images", "hero.png")).text()).toBe("PNGBYTES");
  });

  test("skips a referenced file that does not exist in the workspace", async () => {
    const html = '<img src="images/missing.png">';
    const copied = await copyReferencedAssets(html, fromDir, toDir);
    expect(copied).toEqual([]);
    expect(await Bun.file(join(toDir, "images", "missing.png")).exists()).toBe(false);
  });

  test("returns [] when fromDir is null/empty (no workspace to source from)", async () => {
    const html = '<img src="images/hero.png">';
    expect(await copyReferencedAssets(html, null, toDir)).toEqual([]);
  });
});
