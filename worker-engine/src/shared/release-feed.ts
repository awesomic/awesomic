/**
 * `release.json`: the signed release feed the public `release.yml` publishes and `./awesomic update`
 * reads (plan `successors.md` § 2). One schema, one producer:
 *
 *   { "version": "2026.10.20-1",
 *     "images":  [{ "name": "worker", "repository": "ghcr.io/<owner>/<repo>/worker", "digest": "sha256:…" }, …],
 *     "files":   [{ "path": "docker-compose.selfhost.yml", "sha256": "…" }, …],
 *     "revoked": ["2026.10.18-1"] }
 *
 * `version` is the root `VERSION` file = the `v<version>` tag = the image tag = `worker.started{version}`
 * = `version` on `GET /api/health`. `revoked` is cumulative: every release carries the previous feed's
 * list, and a `revoke/v<version>` tag re-signs the latest feed with one more entry.
 *
 * CLI (run by the public `release.yml`, no install needed):
 *   bun worker-engine/src/shared/release-feed.ts version --tag v<VERSION>
 *   bun worker-engine/src/shared/release-feed.ts build --version <v> --digests <dir> --files-dir <dir> [--previous <release.json>]
 *   bun worker-engine/src/shared/release-feed.ts revoke --feed <release.json> --version <v>
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readAppVersion } from "./app-version.ts";

/** CalVer `YYYY.MM.DD-N`, shared by `VERSION`, tags and image tags. */
export const RELEASE_VERSION_PATTERN = /^\d{4}\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])-[1-9]\d*$/;

/** The images every release publishes, by compose service name (the workflow matrix matches it). */
export const RELEASE_IMAGES = ["worker", "ui", "pptx-sidecar"] as const;

/** The host files every release ships, by path relative to the install directory. */
export const RELEASE_FILES = ["docker-compose.selfhost.yml", "Caddyfile.selfhost", "awesomic"] as const;

export interface ReleaseImage {
  name: (typeof RELEASE_IMAGES)[number];
  repository: string;
  digest: string;
}

export interface ReleaseFile {
  path: (typeof RELEASE_FILES)[number];
  sha256: string;
}

export interface ReleaseFeed {
  version: string;
  images: ReleaseImage[];
  files: ReleaseFile[];
  revoked: string[];
}

const REPOSITORY_PATTERN = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9]+([._-][a-z0-9]+)*)+$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function fail(message: string): never {
  throw new Error(`release.json: ${message}`);
}

function record(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  const actual = Object.keys(value).sort();
  if (actual.join(",") !== [...keys].sort().join(",")) fail(`${where} keys must be exactly ${keys.join(", ")}`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${where} is not valid: ${JSON.stringify(value)}`);
  return value;
}

/** Every listed name exactly once, in the listed order. */
function sameList(actual: string[], expected: readonly string[], what: string): void {
  if (actual.join(",") !== expected.join(",")) fail(`${what} must be exactly ${expected.join(", ")} in that order`);
}

/** Validate an untrusted `release.json` value; throws naming the first problem. */
export function parseReleaseFeed(value: unknown): ReleaseFeed {
  const feed = record(value, "the feed", ["version", "images", "files", "revoked"]);
  const version = text(feed.version, "version", RELEASE_VERSION_PATTERN);
  if (!Array.isArray(feed.images)) fail("images must be an array");
  const images = feed.images.map((raw, i) => {
    const image = record(raw, `images[${i}]`, ["name", "repository", "digest"]);
    return {
      name: text(image.name, `images[${i}].name`, /^[a-z-]+$/) as ReleaseImage["name"],
      repository: text(image.repository, `images[${i}].repository`, REPOSITORY_PATTERN),
      digest: text(image.digest, `images[${i}].digest`, DIGEST_PATTERN),
    };
  });
  sameList(
    images.map((image) => image.name),
    RELEASE_IMAGES,
    "images",
  );
  if (!Array.isArray(feed.files)) fail("files must be an array");
  const files = feed.files.map((raw, i) => {
    const file = record(raw, `files[${i}]`, ["path", "sha256"]);
    return {
      path: text(file.path, `files[${i}].path`, /^[A-Za-z0-9._-]+$/) as ReleaseFile["path"],
      sha256: text(file.sha256, `files[${i}].sha256`, SHA256_PATTERN),
    };
  });
  sameList(
    files.map((file) => file.path),
    RELEASE_FILES,
    "files",
  );
  if (!Array.isArray(feed.revoked)) fail("revoked must be an array");
  const revoked = feed.revoked.map((v, i) => text(v, `revoked[${i}]`, RELEASE_VERSION_PATTERN));
  if (new Set(revoked).size !== revoked.length) fail("revoked lists a version twice");
  return { version, images, files, revoked };
}

/** Stable key order, two-space indent, trailing newline: the bytes that get signed. */
export function serializeReleaseFeed(feed: ReleaseFeed): string {
  return `${JSON.stringify(parseReleaseFeed(feed), null, 2)}\n`;
}

/** A new release's feed; `revoked` carries over from the previous feed, and a revoked version never ships again. */
export function buildReleaseFeed(input: {
  version: string;
  images: ReleaseImage[];
  files: ReleaseFile[];
  previous: ReleaseFeed | null;
}): ReleaseFeed {
  const revoked = input.previous?.revoked ?? [];
  if (revoked.includes(input.version)) fail(`version ${input.version} is revoked`);
  return parseReleaseFeed({ version: input.version, images: input.images, files: input.files, revoked });
}

/** The same feed with `version` added to `revoked` (already revoked → unchanged). */
export function revokeReleaseVersion(feed: ReleaseFeed, version: string): ReleaseFeed {
  text(version, "the revoked version", RELEASE_VERSION_PATTERN);
  if (feed.revoked.includes(version)) return feed;
  return parseReleaseFeed({ ...feed, revoked: [...feed.revoked, version] });
}

/** `VERSION` must be CalVer and equal the pushed tag without its `v`. */
export function releaseVersionForTag(tag: string, versionFile?: string): string {
  const version = text(readAppVersion(versionFile), "VERSION", RELEASE_VERSION_PATTERN);
  if (tag !== `v${version}`) fail(`tag ${tag} does not match VERSION ${version} (want v${version})`);
  return version;
}

/** `<dir>/<name>.json` per image, written by each image job of the workflow. */
function readImageDigests(dir: string): ReleaseImage[] {
  const byName = new Map(
    readdirSync(dir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => {
        const image = JSON.parse(readFileSync(join(dir, entry), "utf8")) as ReleaseImage;
        return [image.name, image] as const;
      }),
  );
  return RELEASE_IMAGES.map((name) => byName.get(name) ?? fail(`no digest for image ${name} in ${dir}`));
}

function hashReleaseFiles(dir: string): ReleaseFile[] {
  return RELEASE_FILES.map((path) => ({
    path,
    sha256: createHash("sha256")
      .update(readFileSync(join(dir, path)))
      .digest("hex"),
  }));
}

function readFeed(path: string): ReleaseFeed {
  return parseReleaseFeed(JSON.parse(readFileSync(path, "utf8")));
}

/** The CLI entry; returns what goes to stdout. */
export function runReleaseFeedCli(argv: string[]): string {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      tag: { type: "string" },
      version: { type: "string" },
      digests: { type: "string" },
      "files-dir": { type: "string" },
      previous: { type: "string" },
      feed: { type: "string" },
    },
  });
  const need = (name: keyof typeof values): string => {
    const value = values[name];
    if (typeof value !== "string" || value === "") throw new Error(`release-feed ${command}: --${name} is required`);
    return value;
  };
  switch (command) {
    case "version":
      return `${releaseVersionForTag(need("tag"))}\n`;
    case "build":
      return serializeReleaseFeed(
        buildReleaseFeed({
          version: need("version"),
          images: readImageDigests(need("digests")),
          files: hashReleaseFiles(need("files-dir")),
          previous: values.previous ? readFeed(values.previous) : null,
        }),
      );
    case "revoke":
      return serializeReleaseFeed(revokeReleaseVersion(readFeed(need("feed")), need("version")));
    default:
      throw new Error("usage: release-feed.ts version|build|revoke [options]");
  }
}

if (import.meta.main) {
  try {
    process.stdout.write(runReleaseFeedCli(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
