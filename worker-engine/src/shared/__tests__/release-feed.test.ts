import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppVersion } from "../app-version.ts";
import { workerStartedEvent } from "../log-events.ts";
import {
  buildReleaseFeed,
  parseReleaseFeed,
  RELEASE_FILES,
  RELEASE_IMAGES,
  RELEASE_VERSION_PATTERN,
  type ReleaseFeed,
  releaseVersionForTag,
  revokeReleaseVersion,
  runReleaseFeedCli,
  serializeReleaseFeed,
} from "../release-feed.ts";

const digest = (n: string) => `sha256:${n.repeat(64)}`;
const images = RELEASE_IMAGES.map((name, i) => ({
  name,
  repository: `ghcr.io/example/studio/${name}`,
  digest: digest(String(i + 1)),
}));
const files = RELEASE_FILES.map((path, i) => ({ path, sha256: String.fromCharCode(97 + i).repeat(64) }));
const feed: ReleaseFeed = { version: "2026.10.20-1", images, files, revoked: ["2026.10.18-1"] };

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "release-feed-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("release.json schema", () => {
  test("the wire names are exactly version, images, files, revoked", () => {
    const wire = JSON.parse(serializeReleaseFeed(feed));
    expect(Object.keys(wire)).toEqual(["version", "images", "files", "revoked"]);
    expect(Object.keys(wire.images[0])).toEqual(["name", "repository", "digest"]);
    expect(Object.keys(wire.files[0])).toEqual(["path", "sha256"]);
    expect(RELEASE_IMAGES).toEqual(["worker", "ui", "pptx-sidecar"]);
    expect(RELEASE_FILES).toEqual(["docker-compose.selfhost.yml", "Caddyfile.selfhost", "awesomic"]);
  });

  test("a valid feed round-trips", () => {
    expect(parseReleaseFeed(JSON.parse(serializeReleaseFeed(feed)))).toEqual(feed);
  });

  test("a feed may list its own version as revoked (the latest release was revoked)", () => {
    expect(parseReleaseFeed({ ...feed, revoked: [feed.version] }).revoked).toEqual([feed.version]);
  });

  const broken: Array<[string, unknown]> = [
    ["a missing field", { version: feed.version, images, files }],
    ["an extra field", { ...feed, channel: "beta" }],
    ["a non-CalVer version", { ...feed, version: "v2026.10.20-1" }],
    ["a tag instead of a digest", { ...feed, images: [{ ...images[0], digest: "latest" }, ...images.slice(1)] }],
    [
      "an image repository with a tag",
      { ...feed, images: [{ ...images[0], repository: "ghcr.io/a/b:1" }, ...images.slice(1)] },
    ],
    ["a missing image", { ...feed, images: images.slice(1) }],
    ["an unknown image", { ...feed, images: [...images, { ...images[0], name: "cursor-sidecar" }] }],
    ["a missing file", { ...feed, files: files.slice(0, 2) }],
    ["a file path with a directory", { ...feed, files: [{ ...files[0], path: "../x" }, ...files.slice(1)] }],
    ["an uppercase sha256", { ...feed, files: [{ ...files[0], sha256: "A".repeat(64) }, ...files.slice(1)] }],
    ["a duplicate revoked version", { ...feed, revoked: ["2026.10.18-1", "2026.10.18-1"] }],
    ["a bad revoked version", { ...feed, revoked: ["2026.13.01-1"] }],
  ];
  for (const [name, value] of broken) {
    test(`refuses ${name}`, () => {
      expect(() => parseReleaseFeed(value)).toThrow(/^release\.json: /);
    });
  }
});

describe("revoked[] is cumulative", () => {
  test("a new release carries the previous feed's revoked list", () => {
    const next = buildReleaseFeed({ version: "2026.10.21-1", images, files, previous: feed });
    expect(next.revoked).toEqual(["2026.10.18-1"]);
    expect(buildReleaseFeed({ version: "2026.10.21-1", images, files, previous: null }).revoked).toEqual([]);
  });

  test("a revoked version can never be released again", () => {
    expect(() => buildReleaseFeed({ version: "2026.10.18-1", images, files, previous: feed })).toThrow(/revoked/);
  });

  test("revoke appends once and keeps everything else", () => {
    const revoked = revokeReleaseVersion(feed, "2026.10.20-1");
    expect(revoked).toEqual({ ...feed, revoked: ["2026.10.18-1", "2026.10.20-1"] });
    expect(revokeReleaseVersion(revoked, "2026.10.20-1")).toEqual(revoked);
    expect(() => revokeReleaseVersion(feed, "latest")).toThrow(/not valid/);
  });
});

describe("one version", () => {
  test("the repo VERSION is CalVer and is what worker.started reports", () => {
    expect(readAppVersion()).toMatch(RELEASE_VERSION_PATTERN);
    expect(workerStartedEvent().version).toBe(readAppVersion());
  });

  test("the release tag must be v<VERSION>", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "VERSION"), "2026.10.20-1\n");
    expect(releaseVersionForTag("v2026.10.20-1", join(dir, "VERSION"))).toBe("2026.10.20-1");
    expect(() => releaseVersionForTag("v2026.10.20-2", join(dir, "VERSION"))).toThrow(/does not match/);
    expect(() => releaseVersionForTag("v2026.10.20-1", join(dir, "missing"))).toThrow(/VERSION is not valid/);
  });
});

describe("CLI used by release.yml", () => {
  test("build reads the image digests and hashes the shipped files", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "digests"));
    for (const image of images) writeFileSync(join(dir, "digests", `${image.name}.json`), JSON.stringify(image));
    for (const path of RELEASE_FILES) writeFileSync(join(dir, path), `content of ${path}\n`);
    writeFileSync(join(dir, "previous.json"), serializeReleaseFeed(feed));

    const out = runReleaseFeedCli([
      "build",
      "--version",
      "2026.10.21-1",
      "--digests",
      join(dir, "digests"),
      "--files-dir",
      dir,
      "--previous",
      join(dir, "previous.json"),
    ]);
    const built = parseReleaseFeed(JSON.parse(out));
    expect(built.version).toBe("2026.10.21-1");
    expect(built.images).toEqual(images);
    expect(built.revoked).toEqual(["2026.10.18-1"]);
    for (const file of built.files) {
      const expected = createHash("sha256")
        .update(readFileSync(join(dir, file.path)))
        .digest("hex");
      expect(file.sha256).toBe(expected);
    }
  });

  test("build fails when an image digest is missing", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "digests"));
    for (const path of RELEASE_FILES) writeFileSync(join(dir, path), "x");
    expect(() =>
      runReleaseFeedCli(["build", "--version", "2026.10.21-1", "--digests", join(dir, "digests"), "--files-dir", dir]),
    ).toThrow(/no digest for image worker/);
  });

  test("revoke re-serializes the feed with one more revoked version", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "release.json"), serializeReleaseFeed(feed));
    const out = runReleaseFeedCli(["revoke", "--feed", join(dir, "release.json"), "--version", "2026.10.20-1"]);
    expect(JSON.parse(out).revoked).toEqual(["2026.10.18-1", "2026.10.20-1"]);
  });

  test("a missing option names itself", () => {
    expect(() => runReleaseFeedCli(["revoke", "--version", "2026.10.20-1"])).toThrow(/--feed is required/);
    expect(() => runReleaseFeedCli(["publish"])).toThrow(/usage/);
  });
});
