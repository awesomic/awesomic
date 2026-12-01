import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCatalogText, REQUIRED_CAPABILITY_IDS } from "../docs-catalog/catalog";
import { buildPublicRegistry } from "../docs-catalog/registry";
import {
  PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION,
  PUBLISH_BUNDLE_MANIFEST_VERSION,
} from "../sites-publish-bundle/constants";
import { type PublishBundleManifestInput, validatePublishBundleManifest } from "../sites-publish-bundle/manifest";
import { parseDocsChangelog } from "./changelog";
import { type DocsPageSource, parseDocsContentSources } from "./content";
import { DOCS_BUNDLE_PATHS, type DocsBundle, renderDocsBundle } from "./render";

export const DOCS_PUBLIC_RELATIVE_ROOT = "ui/public";
export const DOCS_MANIFEST_RELATIVE_PATH = "docs-content/generated/publish-bundle-manifest.json";
export const DOCS_CATALOG_RELATIVE_PATH = "docs-content/capability-catalog.yaml";
export const DOCS_PAGE_RELATIVE_ROOT = "docs-content/pages/capabilities";
export const DOCS_CHANGELOG_RELATIVE_PATH = "docs-content/CHANGELOG.md";
const DOCS_SITE_CATALOG_VALIDATION_EPOCH_MS = Date.parse("2026-11-25T00:00:00.000Z");

const OWNED_COMMIT_TARGETS = [
  { relativePath: `${DOCS_PUBLIC_RELATIVE_ROOT}/docs`, kind: "directory" },
  { relativePath: `${DOCS_PUBLIC_RELATIVE_ROOT}/llms.txt`, kind: "file" },
  { relativePath: `${DOCS_PUBLIC_RELATIVE_ROOT}/studio/docs/llms.txt`, kind: "file" },
  { relativePath: DOCS_MANIFEST_RELATIVE_PATH, kind: "file" },
] as const;

export type DocsSiteBuildErrorCode =
  | "DOCS_SITE_INPUT_INVALID"
  | "DOCS_SITE_STAGE_WRITE_FAILED"
  | "DOCS_SITE_MANIFEST_INVALID"
  | "DOCS_SITE_OUTPUT_UNSAFE"
  | "DOCS_SITE_COMMIT_FAILED"
  | "DOCS_SITE_READBACK_FAILED";

export class DocsSiteBuildError extends Error {
  constructor(readonly code: DocsSiteBuildErrorCode) {
    super(code);
    this.name = "DocsSiteBuildError";
  }
}

export type DocsSiteBuildFault = {
  failStageWriteAt?: number;
  failCommitRenameAt?: number;
  failReadback?: boolean;
};

export type SyncDocsBundleOptions = {
  repoRoot: string;
  bundle: DocsBundle;
  fault?: DocsSiteBuildFault;
};

export type BuildDocsSiteOptions = {
  repoRoot: string;
  check: boolean;
  sourceOrder?: "forward" | "reverse";
  environmentProbe?: string;
  fault?: DocsSiteBuildFault;
};

export type BuildDocsSiteResult = {
  status: "clean" | "drift" | "written";
  expectedBundle: DocsBundle;
  expectedManifestBytes: string;
};

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function safeRoot(repoRoot: string): string {
  const resolved = resolve(repoRoot);
  if (!resolved || resolved === sep) throw new DocsSiteBuildError("DOCS_SITE_INPUT_INVALID");
  return resolved;
}

function mimeForPath(path: string): string {
  const extension = extname(path) as keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION;
  const mime = PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION[extension];
  if (!mime) throw new DocsSiteBuildError("DOCS_SITE_MANIFEST_INVALID");
  return mime;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertExactBundle(bundle: DocsBundle): void {
  if (
    bundle.size !== DOCS_BUNDLE_PATHS.length ||
    DOCS_BUNDLE_PATHS.some((path) => !bundle.has(path)) ||
    [...bundle.keys()].some((path, index) => path !== DOCS_BUNDLE_PATHS[index])
  ) {
    throw new DocsSiteBuildError("DOCS_SITE_INPUT_INVALID");
  }
}

async function writeBundle(root: string, bundle: DocsBundle, fault: DocsSiteBuildFault = {}): Promise<void> {
  let writeCount = 0;
  try {
    for (const path of DOCS_BUNDLE_PATHS) {
      writeCount += 1;
      if (fault.failStageWriteAt === writeCount) {
        throw new DocsSiteBuildError("DOCS_SITE_STAGE_WRITE_FAILED");
      }
      const bytes = bundle.get(path);
      if (bytes === undefined || Buffer.byteLength(bytes, "utf8") === 0) {
        throw new DocsSiteBuildError("DOCS_SITE_INPUT_INVALID");
      }
      const outputPath = join(root, path);
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, bytes, { flag: "wx" });
    }
  } catch (error) {
    if (error instanceof DocsSiteBuildError) throw error;
    throw new DocsSiteBuildError("DOCS_SITE_STAGE_WRITE_FAILED");
  }
}

export async function createDocsBundleManifest(
  bundleRoot: string,
  bundle: DocsBundle,
): Promise<PublishBundleManifestInput> {
  assertExactBundle(bundle);
  const files = await Promise.all(
    [...DOCS_BUNDLE_PATHS].sort(compareStrings).map(async (path) => {
      let bytes: Uint8Array;
      try {
        bytes = await readFile(join(bundleRoot, path));
      } catch {
        throw new DocsSiteBuildError("DOCS_SITE_MANIFEST_INVALID");
      }
      const expected = bundle.get(path);
      if (expected === undefined || !Buffer.from(bytes).equals(Buffer.from(expected))) {
        throw new DocsSiteBuildError("DOCS_SITE_MANIFEST_INVALID");
      }
      return {
        path,
        content_type: mimeForPath(path),
        size_bytes: bytes.byteLength,
        sha256: sha256(bytes),
      };
    }),
  );
  const manifest: PublishBundleManifestInput = {
    schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
    files,
  };
  const validation = await validatePublishBundleManifest({ bundleRoot, manifest });
  if (!validation.ok) throw new DocsSiteBuildError("DOCS_SITE_MANIFEST_INVALID");
  return manifest;
}

function serializeManifest(manifest: PublishBundleManifestInput): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function ensureSafeDirectory(repoRoot: string, relativeDirectory: string): Promise<void> {
  const segments = relativeDirectory.split("/").filter(Boolean);
  let current = repoRoot;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
    } catch (error) {
      if (error instanceof DocsSiteBuildError) throw error;
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
      try {
        await mkdir(current);
      } catch {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
    }
  }
}

async function assertSafeTarget(
  repoRoot: string,
  relativePath: string,
  expectedKind: "directory" | "file",
): Promise<void> {
  await ensureSafeDirectory(repoRoot, dirname(relativePath));
  const target = join(repoRoot, relativePath);
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink() || (expectedKind === "directory" ? !stats.isDirectory() : !stats.isFile())) {
      throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
    }
  } catch (error) {
    if (error instanceof DocsSiteBuildError) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
    }
  }
}

type CommitRecord = {
  target: string;
  backup?: string;
  installed: boolean;
};

async function rollbackCommit(records: readonly CommitRecord[]): Promise<void> {
  for (const record of [...records].reverse()) {
    if (record.installed) await rm(record.target, { recursive: true, force: true });
    if (record.backup) {
      await mkdir(dirname(record.target), { recursive: true });
      await rename(record.backup, record.target);
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function assertReservedFilePathsSafe(repoRoot: string): Promise<void> {
  const publicRoot = join(repoRoot, DOCS_PUBLIC_RELATIVE_ROOT);
  const docsRoot = join(publicRoot, "docs");
  if (await pathExists(docsRoot)) await collectRegularFiles(docsRoot);
  for (const path of DOCS_BUNDLE_PATHS) {
    const target = join(publicRoot, path);
    try {
      const stats = await lstat(target);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
    } catch (error) {
      if (error instanceof DocsSiteBuildError) throw error;
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
    }
  }
}

async function readbackBundle(
  repoRoot: string,
  manifest: PublishBundleManifestInput,
  fault: DocsSiteBuildFault,
): Promise<void> {
  if (fault.failReadback) throw new DocsSiteBuildError("DOCS_SITE_READBACK_FAILED");
  const readbackRoot = await mkdtemp(join(repoRoot, ".docs-site-readback-"));
  try {
    const publicRoot = join(repoRoot, DOCS_PUBLIC_RELATIVE_ROOT);
    for (const path of DOCS_BUNDLE_PATHS) {
      const source = join(publicRoot, path);
      const destination = join(readbackRoot, path);
      const stats = await lstat(source);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new DocsSiteBuildError("DOCS_SITE_READBACK_FAILED");
      }
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, await readFile(source), { flag: "wx" });
    }
    const validation = await validatePublishBundleManifest({ bundleRoot: readbackRoot, manifest });
    if (!validation.ok) throw new DocsSiteBuildError("DOCS_SITE_READBACK_FAILED");
    const sidecar = await readFile(join(repoRoot, DOCS_MANIFEST_RELATIVE_PATH), "utf8");
    if (sidecar !== serializeManifest(manifest)) throw new DocsSiteBuildError("DOCS_SITE_READBACK_FAILED");
  } catch (error) {
    if (error instanceof DocsSiteBuildError) throw error;
    throw new DocsSiteBuildError("DOCS_SITE_READBACK_FAILED");
  } finally {
    await rm(readbackRoot, { recursive: true, force: true });
  }
}

export async function syncDocsBundle(
  options: SyncDocsBundleOptions,
): Promise<{ status: "written"; manifest: PublishBundleManifestInput; manifestBytes: string }> {
  const repoRoot = safeRoot(options.repoRoot);
  const fault = options.fault ?? {};
  assertExactBundle(options.bundle);
  for (const target of OWNED_COMMIT_TARGETS) {
    await assertSafeTarget(repoRoot, target.relativePath, target.kind);
  }
  await assertReservedFilePathsSafe(repoRoot);

  const transactionRoot = await mkdtemp(join(repoRoot, ".docs-site-transaction-"));
  const bundleRoot = join(transactionRoot, "bundle");
  const backupRoot = join(transactionRoot, "backups");
  const manifestCandidate = join(transactionRoot, "manifest.json");
  const records: CommitRecord[] = [];
  let committed = false;
  try {
    await mkdir(bundleRoot);
    await mkdir(backupRoot);
    await writeBundle(bundleRoot, options.bundle, fault);
    const manifest = await createDocsBundleManifest(bundleRoot, options.bundle);
    const manifestBytes = serializeManifest(manifest);
    await writeFile(manifestCandidate, manifestBytes, { flag: "wx" });

    const candidates = [
      join(bundleRoot, "docs"),
      join(bundleRoot, "llms.txt"),
      join(bundleRoot, "studio/docs/llms.txt"),
      manifestCandidate,
    ];
    let commitRenameCount = 0;
    for (const [index, targetContract] of OWNED_COMMIT_TARGETS.entries()) {
      const target = join(repoRoot, targetContract.relativePath);
      const backup = join(backupRoot, String(index));
      const record: CommitRecord = { target, installed: false };
      records.push(record);
      if (await pathExists(target)) {
        await rename(target, backup);
        record.backup = backup;
      }
      commitRenameCount += 1;
      if (fault.failCommitRenameAt === commitRenameCount) {
        throw new DocsSiteBuildError("DOCS_SITE_COMMIT_FAILED");
      }
      const candidate = candidates[index];
      if (!candidate) throw new DocsSiteBuildError("DOCS_SITE_COMMIT_FAILED");
      await rename(candidate, target);
      record.installed = true;
    }

    await readbackBundle(repoRoot, manifest, fault);
    committed = true;
    return { status: "written", manifest, manifestBytes };
  } catch (error) {
    try {
      await rollbackCommit(records);
    } catch {
      throw new DocsSiteBuildError("DOCS_SITE_COMMIT_FAILED");
    }
    if (error instanceof DocsSiteBuildError) throw error;
    throw new DocsSiteBuildError("DOCS_SITE_COMMIT_FAILED");
  } finally {
    if (committed) {
      for (const record of records) {
        if (record.backup) await rm(record.backup, { recursive: true, force: true });
      }
    }
    await rm(transactionRoot, { recursive: true, force: true });
  }
}

async function collectRegularFiles(root: string): Promise<string[]> {
  const output: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
    }
    for (const entry of entries) {
      const absolutePath = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile()) {
        output.push(relative(root, absolutePath).split(sep).join("/"));
      } else {
        throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
      }
    }
  }
  await visit(root);
  return output.sort(compareStrings);
}

async function checkGeneratedState(
  repoRoot: string,
  bundle: DocsBundle,
  manifestBytes: string,
): Promise<"clean" | "drift"> {
  const publicRoot = join(repoRoot, DOCS_PUBLIC_RELATIVE_ROOT);
  const docsRoot = join(publicRoot, "docs");
  try {
    const actualDocsPaths = (await collectRegularFiles(docsRoot)).map((path) => `docs/${path}`);
    const expectedDocsPaths = DOCS_BUNDLE_PATHS.filter((path) => path.startsWith("docs/")).sort(compareStrings);
    if (JSON.stringify(actualDocsPaths) !== JSON.stringify(expectedDocsPaths)) return "drift";
    for (const path of DOCS_BUNDLE_PATHS) {
      const stats = await lstat(join(publicRoot, path));
      if (stats.isSymbolicLink() || !stats.isFile()) return "drift";
      const actual = await readFile(join(publicRoot, path), "utf8");
      if (actual !== bundle.get(path)) return "drift";
    }
    const sidecarStats = await lstat(join(repoRoot, DOCS_MANIFEST_RELATIVE_PATH));
    if (sidecarStats.isSymbolicLink() || !sidecarStats.isFile()) return "drift";
    return (await readFile(join(repoRoot, DOCS_MANIFEST_RELATIVE_PATH), "utf8")) === manifestBytes ? "clean" : "drift";
  } catch (error) {
    if (error instanceof DocsSiteBuildError) throw error;
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "drift";
    throw new DocsSiteBuildError("DOCS_SITE_OUTPUT_UNSAFE");
  }
}

async function expectedBuild(options: BuildDocsSiteOptions): Promise<{
  bundle: DocsBundle;
  manifestBytes: string;
}> {
  const repoRoot = safeRoot(options.repoRoot);
  void options.environmentProbe;
  const readSource = async (relativePath: string): Promise<string> => {
    try {
      return await readFile(join(repoRoot, relativePath), "utf8");
    } catch {
      throw new DocsSiteBuildError("DOCS_SITE_INPUT_INVALID");
    }
  };
  const catalogSource = await readSource(DOCS_CATALOG_RELATIVE_PATH);
  // Live evidence freshness is enforced by docs:check-registry. The site build
  // uses a source-controlled validation epoch so regenerated bytes never depend
  // on the machine clock.
  const catalog = await parseCatalogText(catalogSource, {
    repoRoot,
    now: new Date(DOCS_SITE_CATALOG_VALIDATION_EPOCH_MS),
  });
  const registry = buildPublicRegistry(catalog);
  const ids = options.sourceOrder === "reverse" ? [...REQUIRED_CAPABILITY_IDS].reverse() : [...REQUIRED_CAPABILITY_IDS];
  const sources: DocsPageSource[] = await Promise.all(
    ids.map(async (id) => {
      const path = `${DOCS_PAGE_RELATIVE_ROOT}/${id}.md`;
      return { path, source: await readSource(path) };
    }),
  );
  const pages = parseDocsContentSources(sources, registry);
  const changelog = parseDocsChangelog(await readSource(DOCS_CHANGELOG_RELATIVE_PATH));
  const bundle = renderDocsBundle(pages, registry, changelog);
  const stagingRoot = await mkdtemp(join(repoRoot, ".docs-site-expected-"));
  try {
    await writeBundle(stagingRoot, bundle);
    const manifest = await createDocsBundleManifest(stagingRoot, bundle);
    return { bundle, manifestBytes: serializeManifest(manifest) };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

export async function buildDocsSite(options: BuildDocsSiteOptions): Promise<BuildDocsSiteResult> {
  const repoRoot = safeRoot(options.repoRoot);
  const expected = await expectedBuild(options);
  if (options.check) {
    return {
      status: await checkGeneratedState(repoRoot, expected.bundle, expected.manifestBytes),
      expectedBundle: expected.bundle,
      expectedManifestBytes: expected.manifestBytes,
    };
  }
  const result = await syncDocsBundle({ repoRoot, bundle: expected.bundle, fault: options.fault });
  return {
    status: result.status,
    expectedBundle: expected.bundle,
    expectedManifestBytes: expected.manifestBytes,
  };
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--check");
  if (unknown.length > 0) throw new DocsSiteBuildError("DOCS_SITE_INPUT_INVALID");
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const result = await buildDocsSite({ repoRoot, check: args.includes("--check") });
  if (result.status === "drift") {
    console.error("DOCS_SITE_DRIFT: generated Studio Docs bytes are not current. Run bun run docs:build-site.");
    process.exitCode = 1;
    return;
  }
  console.log(
    result.status === "clean" ? "Studio Docs generated bytes are current." : "Wrote Studio Docs generated bytes.",
  );
}

if (import.meta.main) await main();
