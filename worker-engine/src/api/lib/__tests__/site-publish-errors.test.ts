import { describe, expect, test } from "bun:test";
import { AmbiguousSitePublishAssetsError } from "../site-publish-errors.ts";
import { classifySitePublishFailure } from "../site-publish-failure-reason.ts";

describe("AmbiguousSitePublishAssetsError", () => {
  test("names both files claiming an address and says how to publish again", () => {
    const error = new AmbiguousSitePublishAssetsError([
      { path: "/assets/logo.png", claimants: ["out/assets/logo.png", "out/blog/assets/logo.png"] },
    ]);

    expect(error.message).toBe(
      [
        'ambiguous_assets: ["/assets/logo.png"]',
        "/assets/logo.png is claimed by out/assets/logo.png and out/blog/assets/logo.png.",
        "Each address must come from one file: remove, rename or move the extra file or page, then publish again.",
      ].join("\n"),
    );
    expect(error.ambiguous_assets).toEqual(["/assets/logo.png"]);
    expect(error.toJSON()).toMatchObject({
      code: "AMBIGUOUS_SITE_ASSETS",
      statusCode: 409,
      ambiguous_assets: ["/assets/logo.png"],
    });
  });

  test("one saved path held twice in Files is said as such, not as a file colliding with itself", () => {
    const error = new AmbiguousSitePublishAssetsError([
      { path: "/blog/a/index.html", claimants: ["out/blog/a/index.html", "out/blog/a/index.html"] },
    ]);

    expect(error.message.split("\n")[1]).toBe(
      "/blog/a/index.html is saved more than once in Files, with different content: delete the extra copy in Files, since the workspace shows only one.",
    );
  });

  test("addresses are sorted, and only the first five are spelled out", () => {
    const conflicts = ["/f", "/e", "/d", "/c", "/b", "/a", "/g"].map((path) => ({
      path,
      claimants: [`one${path}`, `two${path}`],
    }));
    const lines = new AmbiguousSitePublishAssetsError(conflicts).message.split("\n");

    expect(lines[0]).toBe('ambiguous_assets: ["/a","/b","/c","/d","/e","/f","/g"]');
    expect(lines.slice(1, 6).map((line) => line.split(" ")[0])).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    expect(lines[6]).toBe("2 more addresses collide the same way.");
  });

  test("one address past the first five reads in the singular", () => {
    const conflicts = ["/a", "/b", "/c", "/d", "/e", "/f"].map((path) => ({
      path,
      claimants: [`one${path}`, `two${path}`],
    }));

    expect(new AmbiguousSitePublishAssetsError(conflicts).message.split("\n")[6]).toBe(
      "1 more address collides the same way.",
    );
  });

  test("a crowded address names five claimants and counts the rest", () => {
    const claimants = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `out/${name}.png`);
    const error = new AmbiguousSitePublishAssetsError([{ path: "/x.png", claimants }]);

    expect(error.message.split("\n")[1]).toBe(
      "/x.png is claimed by out/a.png, out/b.png, out/c.png, out/d.png, out/e.png and 2 more.",
    );
  });

  test("the stored failure still counts addresses from the first line, whatever the file names hold", () => {
    const error = new AmbiguousSitePublishAssetsError([
      { path: "/a.woff2", claimants: ['fonts/"a" [old].woff2', "fonts/a.woff2"] },
      { path: "/b.woff2", claimants: ["fonts/b].woff2", "fonts/b.woff2"] },
    ]);

    expect(classifySitePublishFailure(error.message)).toEqual({ reason: "ambiguous_assets", asset_count: 2 });
  });
});
