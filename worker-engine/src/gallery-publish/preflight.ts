/**
 * Gallery freeze preflight — walks a candidate showcase's dependency closure
 * (entry HTML, then its local CSS files, then their local assets) and either
 * returns the exact file set to copy or a specific, authoring-facing
 * rejection. A failed preflight must never become a public broken showcase,
 * so this runs before any byte is copied.
 *
 * Built as a policy layer on top of `shared/html-asset-refs.ts`'s audit
 * functions rather than a second HTML/CSS parser: this module only adds the
 * "which excluded refs are actually forbidden" and "does the included ref
 * exist on disk" decisions.
 */

import { dirname, extname, join, normalize } from "node:path";
import {
  type AssetRefClassification,
  auditCssAssetRefs,
  auditLocalAssetRefs,
  auditScriptAssetRefs,
} from "../shared/html-asset-refs.ts";
import { isMediaFilePath } from "../shared/media-kind.ts";
import { isPublicIndexAssetPath } from "../shared/public-page-assets.ts";
import {
  type PublishBundlePathErrorCode,
  publishBundlePathCollisionKey,
  publishBundlePathError,
} from "../sites-publish-bundle/manifest.ts";

export type GalleryPreflightRejectionCode =
  | "GALLERY_PREFLIGHT_ENTRY_MISSING"
  | "GALLERY_PREFLIGHT_ENTRY_UNREADABLE"
  | "GALLERY_PREFLIGHT_REJECTED_SCHEME"
  | "GALLERY_PREFLIGHT_PROTOCOL_RELATIVE"
  | "GALLERY_PREFLIGHT_ROOT_ABSOLUTE"
  | "GALLERY_PREFLIGHT_TRAVERSAL"
  | "GALLERY_PREFLIGHT_NON_CANONICAL_PATH"
  | "GALLERY_PREFLIGHT_CASE_COLLISION"
  | "GALLERY_PREFLIGHT_MISSING_DEPENDENCY"
  | "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE";

export interface GalleryPreflightRejection {
  code: GalleryPreflightRejectionCode;
  /** The file that contained the offending reference (relative to sourceRoot). */
  referencedFrom: string;
  /** The raw ref exactly as written in that file. */
  ref: string;
  /** Present for GALLERY_PREFLIGHT_REJECTED_SCHEME. */
  scheme?: string;
}

export type GalleryPreflightResult =
  | { ok: true; files: string[] }
  | { ok: false; rejections: GalleryPreflightRejection[] };

export interface GalleryPreflightSource {
  /** Read a text file (HTML/CSS) at a sourceRoot-relative path; null if missing. */
  readText(relativePath: string): Promise<string | null>;
  /** True when a sourceRoot-relative path exists as a regular file (any type). */
  exists(relativePath: string): Promise<boolean>;
  /** Read the exact bytes of any file (HTML/CSS/image/video/font); null if missing. */
  readBytes(relativePath: string): Promise<Uint8Array | null>;
}

/**
 * Reasons that are rejectable on their own, whatever they point at. Note that
 * `external-scheme` is deliberately NOT here: whether a scheme is a problem
 * depends on the scheme, which `schemeRejectionFor` decides.
 */
const REJECTABLE_REASON_TO_CODE: Partial<
  Record<NonNullable<AssetRefClassification["reason"]>, GalleryPreflightRejectionCode>
> = {
  "protocol-relative": "GALLERY_PREFLIGHT_PROTOCOL_RELATIVE",
  "root-absolute": "GALLERY_PREFLIGHT_ROOT_ABSOLUTE",
  traversal: "GALLERY_PREFLIGHT_TRAVERSAL",
};

/**
 * The schemes that make a frozen copy INCOMPLETE, and therefore the only ones
 * that may fail a freeze.
 *
 * `file:` qualifies because it names bytes on someone's laptop: unfetchable, so
 * the copy would be missing content it references (the plan's "Solutions"
 * case). That is the entire test — "can this reference leave the bundle
 * incomplete", not "is this reference local".
 *
 * Nothing else qualifies, for two distinct reasons:
 *
 * - Declared passive HTTPS media is snapshotted by freeze after this local
 *   closure check. Other `http:`/`https:` resources are left exactly as
 *   written and not copied, the way any static bundler treats them, and they
 *   are not the drift this feature prevents: freezing protects a showcase from
 *   ITS OWN mutable source workspace, and `https://fonts.googleapis.com/...` is
 *   not that workspace. Rejecting them was measured against real bytes and is
 *   unshippable — the live SOLELAB showcase, and most generated designs, link
 *   Google Fonts, so a blanket external-scheme rejection made typical designs
 *   impossible to submit OR migrate.
 * - `mailto:`/`tel:` are navigation and `data:` is inline content. None of them
 *   is an asset source at all, so there is nothing to copy and nothing to miss.
 *   Rejecting these broke the ordinary case even harder than the fonts did:
 *   nearly every generated landing page carries a contact link.
 *
 * Keeping this a named set of its own — rather than an allow-list of everything
 * else — is what stops `file:` riding along on a future widening. Active
 * third-party content stays governed by the artifact CSP and the iframe
 * sandbox, which this does not touch.
 */
const UNCOPYABLE_SCHEMES = new Set(["file"]);

/**
 * `/cdn-cgi/` is the CDN's reserved namespace (for example the email-obfuscation
 * decoder it injects into HTML). A page saved from CDN-rewritten output carries
 * that script, and the host edge serves it, so it is not a missing project file.
 * Left as written, like any other external reference. Only this exact prefix:
 * every other root-absolute path still fails, because nothing would serve it.
 */
const CDN_RESERVED_PATH = /^\/cdn-cgi\//;

const MANIFEST_PATH_ERROR_TO_PREFLIGHT_CODE: Record<PublishBundlePathErrorCode, GalleryPreflightRejectionCode> = {
  MANIFEST_FILE_PATH_INVALID: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_EMPTY: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_ABSOLUTE: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE",
  MANIFEST_FILE_PATH_TRAVERSAL: "GALLERY_PREFLIGHT_TRAVERSAL",
  MANIFEST_FILE_PATH_DOT_SEGMENT: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_EMPTY_SEGMENT: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_BACKSLASH: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_TOO_LONG: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
  MANIFEST_FILE_PATH_NON_CANONICAL: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
};

/** The rejection an external-scheme ref earns, or null when it is simply not a copyable asset. */
function schemeRejectionFor(scheme: string | undefined): GalleryPreflightRejectionCode | null {
  return scheme !== undefined && UNCOPYABLE_SCHEMES.has(scheme) ? "GALLERY_PREFLIGHT_REJECTED_SCHEME" : null;
}

function resolveRef(referencingPath: string, ref: string): string {
  return normalize(join(dirname(referencingPath), ref));
}

/**
 * Classify one file's audit entries into (a) rejections that must fail the
 * whole preflight and (b) local refs that must exist on disk. Entries that are
 * neither (empty/fragment, a linked HTML page, extensionless anchor navigation,
 * an absolute http(s) URL, a `mailto:`/`tel:` link, a `data:` payload) are the
 * same refs `extractLocalAssetRefs` silently drops for ordinary asset
 * materialization.
 */
function splitAuditEntries(
  referencedFrom: string,
  entries: AssetRefClassification[],
): { rejections: GalleryPreflightRejection[]; localRefs: string[] } {
  const rejections: GalleryPreflightRejection[] = [];
  const localRefs: string[] = [];
  for (const entry of entries) {
    if (entry.included && entry.ref) {
      localRefs.push(entry.ref);
      continue;
    }
    if (!entry.reason) continue;
    if (entry.reason === "root-absolute" && CDN_RESERVED_PATH.test(entry.raw)) continue;
    const code =
      entry.reason === "external-scheme"
        ? schemeRejectionFor(entry.scheme)
        : // empty-or-fragment / page-document / anchor-navigation-no-extension: not an error
          (REJECTABLE_REASON_TO_CODE[entry.reason] ?? null);
    if (!code) continue;
    rejections.push({ code, referencedFrom, ref: entry.raw, scheme: entry.scheme });
  }
  return { rejections, localRefs };
}

/** A file a page's script may load at run time: any media kind, or a WebAssembly decoder. */
function isScriptLoadedAssetPath(path: string): boolean {
  return isMediaFilePath(path) || extname(path).toLowerCase() === ".wasm";
}

/** A JavaScript module a script may import. */
function isModuleScriptPath(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext === ".js" || ext === ".mjs";
}

function isScriptFileAssetPath(path: string): boolean {
  return isScriptLoadedAssetPath(path) || isModuleScriptPath(path);
}

/**
 * Walk the dependency closure of `entryPath` inside `sourceRoot`: entry HTML,
 * then every local CSS file it references, then every local asset either
 * references. Returns the exact relative-path file set to copy, or every
 * rejection found (not just the first — an author fixing one problem at a
 * time against a truncated report is a bad loop).
 */
export async function runGalleryPreflight(
  source: GalleryPreflightSource,
  entryPath: string,
): Promise<GalleryPreflightResult> {
  const entryHtml = await source.readText(entryPath);
  if (entryHtml === null) {
    return {
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_ENTRY_MISSING", referencedFrom: entryPath, ref: entryPath }],
    };
  }

  const { files, visitedCss, rejections } = await walkPageDependencies(source, entryPath, entryHtml);

  // Keep admission and activation on one lexical file-path contract. Without
  // this check, a path could pass dependency discovery, create gallery rows,
  // and only then fail the final manifest validator with a generic activation
  // error (for example "logo?.svg").
  const collisionKeys = new Set<string>();
  for (const path of files) {
    const pathError = publishBundlePathError(path);
    if (pathError) {
      rejections.push({
        code: MANIFEST_PATH_ERROR_TO_PREFLIGHT_CODE[pathError],
        referencedFrom: entryPath,
        ref: path,
      });
    }
    // Hero.png and hero.png would be one file on a case-insensitive
    // filesystem; the manifest validator refuses the pair, so say so here.
    const key = publishBundlePathCollisionKey(path);
    if (collisionKeys.has(key))
      rejections.push({ code: "GALLERY_PREFLIGHT_CASE_COLLISION", referencedFrom: entryPath, ref: path });
    collisionKeys.add(key);
  }

  // Existence check runs last so every reachable file is checked in one pass
  // (an author fixing a missing asset shouldn't have to re-run once per file).
  // CSS files were already read above (readText doubles as their existence
  // check); only the leaf assets (images/fonts/video/etc.) need this pass.
  // A copy carries only what a shared page may (`isPublicIndexAssetPath`), so
  // any other type is refused before existence: the owner's reader cannot read
  // it, and the agent's live dry run, which can, must refuse it the same way.
  for (const path of files) {
    if (path === entryPath || visitedCss.has(path)) continue;
    if (!isPublicIndexAssetPath(path)) {
      rejections.push({ code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: entryPath, ref: path });
    } else if (!(await source.exists(path))) {
      rejections.push({ code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: entryPath, ref: path });
    }
  }

  if (rejections.length > 0) return { ok: false, rejections };
  return { ok: true, files: [...files].sort() };
}

/** What a page loads: every local file reachable from it, and the references that can never be frozen. */
export interface PageDependencyWalk {
  /** Every local file the page loads, the page itself included, relative to the source root. */
  files: Set<string>;
  /** The stylesheets among `files`; reading them doubled as their existence check. */
  visitedCss: Set<string>;
  rejections: GalleryPreflightRejection[];
}

/**
 * Walk what the page at `entryPath` loads: its local CSS files, every local
 * asset either references, and the files its scripts name. The one definition
 * of "the files a page loads": the Trends freeze copies exactly this set and a
 * shared page makes exactly this set public, so the two cannot disagree.
 */
export async function walkPageDependencies(
  source: Pick<GalleryPreflightSource, "readText" | "exists">,
  entryPath: string,
  entryHtml: string,
): Promise<PageDependencyWalk> {
  const rejections: GalleryPreflightRejection[] = [];
  const files = new Set<string>([entryPath]);
  const visitedCss = new Set<string>();

  // A page loads media from script too — a three.js scene fetches its .glb by
  // a path written in the code, and its decoder's .wasm beside it — so script
  // literals of any media kind, or WebAssembly, count.
  const assetOptions = { sourcePath: entryPath, isExtraRuntimeAssetPath: isScriptLoadedAssetPath };
  const htmlEntries = auditLocalAssetRefs(entryHtml, assetOptions);
  const htmlAudit = splitAuditEntries(
    entryPath,
    htmlEntries.filter((entry) => !entry.inInertScript),
  );
  rejections.push(...htmlAudit.rejections);

  /** A file the page may load: carried when it is there, never a rejection. */
  const carryIfPresent = async (resolved: string): Promise<boolean> => {
    if (publishBundlePathError(resolved) || !isPublicIndexAssetPath(resolved)) return false;
    if (files.has(resolved)) return true;
    if (!(await source.exists(resolved))) return false;
    files.add(resolved);
    return true;
  };

  const cssQueue: string[] = [];
  const scriptPaths: string[] = [];
  for (const ref of htmlAudit.localRefs) {
    const resolved = resolveRef(entryPath, ref);
    const ext = extname(resolved).toLowerCase();
    if (ext === ".css") cssQueue.push(resolved);
    else files.add(resolved);
    if (ext === ".js" || ext === ".mjs") scriptPaths.push(resolved);
  }

  // An inert script block (a `text/plain` snippet, `application/ld+json`) names
  // files nothing loads — a page that offers copy-paste HTML names the files of
  // that HTML — so they are hints like a script file's strings: carried when
  // they are there, never a rejection.
  for (const entry of htmlEntries) {
    if (entry.inInertScript && entry.included && entry.ref) await carryIfPresent(resolveRef(entryPath, entry.ref));
  }

  // A script file the page loads is often a library whose strings name files
  // the page never fetches, so its literals are hints, not declared
  // dependencies: one that resolves to a file is carried, and none can reject
  // the submission. A missing script itself is caught by the existence pass.
  // A module it imports is named relative to the importing script and is
  // scanned in turn, once; a file it fetches is named relative to the page.
  const scriptOptions = { sourcePath: entryPath, isExtraRuntimeAssetPath: isScriptFileAssetPath };
  const visitedScripts = new Set<string>();
  while (scriptPaths.length > 0) {
    const scriptPath = scriptPaths.shift();
    if (!scriptPath || visitedScripts.has(scriptPath)) continue;
    visitedScripts.add(scriptPath);
    const script = await source.readText(scriptPath);
    if (script === null) continue;
    for (const entry of auditScriptAssetRefs(script, scriptOptions)) {
      if (!entry.included || !entry.ref) continue;
      const isModule = isModuleScriptPath(entry.ref.split(/[?#]/)[0] ?? "");
      const resolved = resolveRef(isModule ? scriptPath : entryPath, entry.ref);
      if (!(await carryIfPresent(resolved))) continue;
      if (isModule) scriptPaths.push(resolved);
    }
  }

  while (cssQueue.length > 0) {
    const cssPath = cssQueue.shift();
    if (!cssPath || visitedCss.has(cssPath)) continue;
    visitedCss.add(cssPath);
    files.add(cssPath);

    const cssContent = await source.readText(cssPath);
    if (cssContent === null) {
      rejections.push({ code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: entryPath, ref: cssPath });
      continue;
    }
    const cssAudit = splitAuditEntries(cssPath, auditCssAssetRefs(cssContent, { sourcePath: cssPath }));
    rejections.push(...cssAudit.rejections);
    for (const ref of cssAudit.localRefs) {
      const resolved = resolveRef(cssPath, ref);
      if (extname(resolved).toLowerCase() === ".css") cssQueue.push(resolved);
      else files.add(resolved);
    }
  }

  return { files, visitedCss, rejections };
}
