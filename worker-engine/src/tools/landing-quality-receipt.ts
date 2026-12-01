import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { z } from "zod/v4";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "../shared/html-asset-refs.ts";

export const LANDING_QUALITY_RECEIPT_KIND = "landing_quality_receipt";
export const LANDING_QUALITY_RECEIPT_VERSION = 2;
/**
 * The page a landing tool (`screenshot_page`, `score_html`) takes: an `.html`
 * or `.htm` file in any letter case. The case is spelled out rather than set
 * by a flag because a tool listing carries the pattern without its flags, and
 * the tools check it on their input, before any work, with the same words the
 * receipt below refuses with.
 */
const LANDING_HTML_PATH_PATTERN = /\.[Hh][Tt][Mm][Ll]?$/;
const LANDING_HTML_PATH_REFUSAL = 'must name an .html or .htm file in your task workspace, such as "index.html"';
/**
 * A `scheme://` prefix: `https://example.com/index.html` passes the page
 * pattern and would resolve as the workspace folder `https:/example.com`. It
 * is checked by a refinement, not folded into the listed pattern, so no tool
 * listing carries a lookahead a provider's schema regex engine might reject.
 */
const WEB_ADDRESS_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WEB_ADDRESS_REFUSAL = "is a web address, not a file in your task workspace";

/**
 * The `file_path` schema both landing tools take: the page pattern, plus a
 * refusal of web addresses that names where they go instead.
 */
export function landingPagePathSchema(webAddressAlternative: string) {
  return z
    .string()
    .regex(LANDING_HTML_PATH_PATTERN, LANDING_HTML_PATH_REFUSAL)
    .refine((path) => !WEB_ADDRESS_PREFIX.test(path), `${WEB_ADDRESS_REFUSAL}; ${webAddressAlternative}`);
}

const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?["']?([^"'\s);]+)["']?\s*\)?/gi;
const JS_MODULE_REF_RE = /(?:\bfrom\s*|\bimport\s*\(|\bnew\s+URL\s*\()["'`]([^"'`]+)["'`]/gi;
const JS_ASSET_REF_RE =
  /["'`]([^"'`\s()]+\.(?:css|js|mjs|cjs|json|png|jpe?g|webp|avif|gif|bmp|ico|svg|mp4|webm|mov|mp3|wav|m4a|woff2?|ttf|otf|eot)(?:\?[^"'`]*)?)["'`]/gi;

export interface LandingQualityReceipt {
  kind: typeof LANDING_QUALITY_RECEIPT_KIND;
  version: typeof LANDING_QUALITY_RECEIPT_VERSION;
  artifact_path: string;
  artifact_sha256: string;
  bundle_sha256: string;
  runtime_dependencies: LandingQualityRuntimeDependency[];
}

export interface LandingQualityRuntimeDependency {
  path: string;
  status: number;
  sha256: string | null;
}

export interface ServedLandingDependency {
  requestPath: string;
  status: number;
  sha256: string | null;
}

/**
 * Bind one quality-tool result to the exact HTML bytes and local dependency
 * bundle it inspected. Missing dependencies are included as stable sentinels,
 * so a later create/delete is also detected by finalization.
 */
export async function buildLandingQualityReceipt(input: {
  workspaceRoot: string;
  filePath: string;
  runtimeDependencies?: readonly LandingQualityRuntimeDependency[];
}): Promise<LandingQualityReceipt> {
  const workspaceRoot = resolve(input.workspaceRoot);
  const artifactPath = workspaceRelativePath(workspaceRoot, input.filePath);
  if (!LANDING_HTML_PATH_PATTERN.test(artifactPath)) throw new Error(`file_path ${LANDING_HTML_PATH_REFUSAL}`);

  const artifactBytes = await readFile(join(workspaceRoot, artifactPath));
  const dependencies = await collectLandingDependencyEntries(
    workspaceRoot,
    artifactPath,
    artifactBytes.toString("utf-8"),
  );
  const runtimeDependencies = normalizeRuntimeDependencies(input.runtimeDependencies ?? []);
  const bundleHash = createHash("sha256");
  for (const entry of dependencies.sort((a, b) => a.path.localeCompare(b.path))) {
    bundleHash.update(entry.path).update("\0").update(entry.digest).update("\0");
  }
  for (const dependency of runtimeDependencies) {
    bundleHash
      .update("runtime\0")
      .update(dependency.path)
      .update("\0")
      .update(String(dependency.status))
      .update("\0")
      .update(dependency.sha256 ?? "missing")
      .update("\0");
  }

  const receipt: LandingQualityReceipt = {
    kind: LANDING_QUALITY_RECEIPT_KIND,
    version: LANDING_QUALITY_RECEIPT_VERSION,
    artifact_path: artifactPath,
    artifact_sha256: sha256(artifactBytes),
    bundle_sha256: bundleHash.digest("hex"),
    runtime_dependencies: runtimeDependencies,
  };
  return receipt;
}

export function isLandingQualityReceipt(value: unknown): value is LandingQualityReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return (
    receipt.kind === LANDING_QUALITY_RECEIPT_KIND &&
    receipt.version === LANDING_QUALITY_RECEIPT_VERSION &&
    typeof receipt.artifact_path === "string" &&
    /^[a-f0-9]{64}$/.test(String(receipt.artifact_sha256)) &&
    /^[a-f0-9]{64}$/.test(String(receipt.bundle_sha256)) &&
    Array.isArray(receipt.runtime_dependencies) &&
    receipt.runtime_dependencies.every(isLandingQualityRuntimeDependency)
  );
}

export function landingRuntimeDependenciesFromRequests(input: {
  workspaceRoot: string;
  filePath: string;
  requests: readonly ServedLandingDependency[];
}): LandingQualityRuntimeDependency[] {
  const workspaceRoot = resolve(input.workspaceRoot);
  const artifactPath = workspaceRelativePath(workspaceRoot, input.filePath);
  const servedRoot = dirname(artifactPath);
  return normalizeRuntimeDependencies(
    input.requests.map((request) => ({
      path: normalize(join(servedRoot, normalizeRequestPath(request.requestPath))),
      status: request.status,
      sha256: request.sha256,
    })),
  );
}

export async function landingRuntimeDependencyIssues(
  workspaceRoot: string,
  receipt: LandingQualityReceipt,
): Promise<string[]> {
  const root = resolve(workspaceRoot);
  const issues: string[] = [];
  let dependencies: LandingQualityRuntimeDependency[];
  let realRoot: string;
  try {
    dependencies = normalizeRuntimeDependencies(receipt.runtime_dependencies);
    realRoot = await realpath(root);
  } catch {
    return ["Runtime dependency inventory is invalid or the workspace is unavailable."];
  }
  if (!dependencies.some((dependency) => dependency.path === receipt.artifact_path)) {
    issues.push(`Runtime dependency inventory did not include the rendered HTML: ${receipt.artifact_path}.`);
  }
  for (const dependency of dependencies) {
    if (dependency.status < 200 || dependency.status >= 300 || dependency.sha256 === null) {
      issues.push(`Runtime dependency did not load successfully: ${dependency.path} (${dependency.status}).`);
      continue;
    }
    try {
      const candidate = await realpath(join(realRoot, dependency.path));
      const rel = relative(realRoot, candidate);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("outside workspace");
      const bytes = await readFile(candidate);
      if (sha256(bytes) !== dependency.sha256) {
        issues.push(`Runtime dependency changed after screenshot evidence: ${dependency.path}.`);
      }
    } catch {
      issues.push(`Runtime dependency is missing after screenshot evidence: ${dependency.path}.`);
    }
  }
  return issues;
}

export function qualityWorkspaceRoot(filePath: string): string {
  for (const candidate of [process.env.SOMIC_TASK_CWD, process.env.RUN_ARTIFACTS_DIR]) {
    if (candidate?.trim()) return resolve(candidate);
  }
  return isAbsolute(filePath) ? dirname(resolve(filePath)) : process.cwd();
}

export async function collectLandingDependencyEntries(
  workspaceRoot: string,
  artifactPath: string,
  html: string,
): Promise<Array<{ path: string; digest: string }>> {
  const entries = new Map<string, string>();
  entries.set(artifactPath, sha256(Buffer.from(html)));
  const pending = resolveRefs(
    artifactPath,
    extractLocalAssetRefs(html, { sourcePath: artifactPath, includeRootAbsolute: true }),
  );
  const visited = new Set<string>();

  while (pending.length > 0) {
    const path = pending.shift() as string;
    if (visited.has(path)) continue;
    visited.add(path);
    let bytes: Buffer;
    try {
      bytes = await readFile(join(workspaceRoot, path));
      entries.set(path, sha256(bytes));
    } catch {
      entries.set(path, "missing");
      continue;
    }
    if (/\.css$/i.test(path)) {
      const css = bytes.toString("utf-8");
      pending.push(
        ...resolveRefs(path, [
          ...extractLocalCssAssetRefs(css, { sourcePath: path, includeRootAbsolute: true }),
          ...regexRefs(css, CSS_IMPORT_RE),
        ]),
      );
    } else if (/\.(?:m?js|cjs)$/i.test(path)) {
      const javascript = bytes.toString("utf-8");
      pending.push(
        ...resolveRefs(path, [...regexRefs(javascript, JS_MODULE_REF_RE), ...regexRefs(javascript, JS_ASSET_REF_RE)]),
      );
    }
  }
  return [...entries].map(([path, digest]) => ({ path, digest }));
}

function regexRefs(source: string, pattern: RegExp): string[] {
  pattern.lastIndex = 0;
  return [...source.matchAll(pattern)].map((match) => match[1] ?? "").filter(Boolean);
}

function resolveRefs(sourcePath: string, refs: readonly string[]): string[] {
  return refs
    .map((ref) => {
      const clean = (ref.split("#")[0]?.split("?")[0] ?? "").trim();
      return clean.startsWith("/") ? clean.replace(/^\/+/, "") : normalize(join(dirname(sourcePath), clean));
    })
    .filter((path) => path !== "" && path !== "." && !path.startsWith("..") && !isAbsolute(path));
}

function workspaceRelativePath(workspaceRoot: string, filePath: string): string {
  const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const rel = relative(workspaceRoot, absolute);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("file_path must be inside the task workspace");
  return normalize(rel);
}

function normalizeRuntimeDependencies(
  dependencies: readonly LandingQualityRuntimeDependency[],
): LandingQualityRuntimeDependency[] {
  const byPath = new Map<string, LandingQualityRuntimeDependency>();
  for (const dependency of dependencies) {
    const path = normalize(dependency.path);
    if (
      !path ||
      path === "." ||
      path.startsWith("..") ||
      isAbsolute(path) ||
      !Number.isInteger(dependency.status) ||
      dependency.status < 100 ||
      dependency.status > 599 ||
      (dependency.sha256 !== null && !/^[a-f0-9]{64}$/.test(dependency.sha256))
    ) {
      throw new Error("runtime dependency inventory is invalid");
    }
    const normalized = { path, status: dependency.status, sha256: dependency.sha256 };
    const prior = byPath.get(path);
    if (prior && (prior.status !== normalized.status || prior.sha256 !== normalized.sha256)) {
      throw new Error(`runtime dependency inventory conflicts for ${path}`);
    }
    byPath.set(path, normalized);
  }
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function normalizeRequestPath(requestPath: string): string {
  const clean = requestPath.replace(/^\/+/, "");
  if (!clean || clean === "." || clean.split(/[\\/]/).includes("..") || isAbsolute(clean)) {
    throw new Error("runtime request path is outside the served landing bundle");
  }
  return clean;
}

function isLandingQualityRuntimeDependency(value: unknown): value is LandingQualityRuntimeDependency {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const dependency = value as Record<string, unknown>;
  return (
    typeof dependency.path === "string" &&
    dependency.path.length > 0 &&
    typeof dependency.status === "number" &&
    Number.isInteger(dependency.status) &&
    dependency.status >= 100 &&
    dependency.status <= 599 &&
    (dependency.sha256 === null || /^[a-f0-9]{64}$/.test(String(dependency.sha256)))
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
