/**
 * Resolve one HTML/CSS asset reference to the project file that backs it.
 *
 * An asset reference in a generated page (`images/logo.png`) lives in URL
 * space. Project file names, workspace paths and `site_publish_assets.path`
 * live in path space. This module is the one place on the client where a URL
 * becomes a path, and it is a MIRROR of the server rule — never a second
 * implementation of it:
 *
 *   - URL→path translation:
 *     `worker-engine/src/shared/html-asset-refs.ts` (`decodeRef`, `cleanRef`,
 *     `classifyRef`, `isWithinBase`) — decode exactly once, over the whole ref,
 *     at entry.
 *   - page-dir join:
 *     `worker-engine/src/api/lib/site-auto-publish.ts` `resolveProjectAssetName`.
 *   - project-file path precedence:
 *     `worker-engine/src/project-files/project-file-path.ts`
 *     `resolveProjectFilePathEntry` — folder chain, then `source_path` stamp,
 *     then bare name. Its client copy is `./project-file-path.ts`.
 *
 * Changing the rule here without changing it there is a bug in both. The
 * cross-workspace parity test is
 * `ui/src/lib/__tests__/project-html-asset-ref.parity.test.ts` — it runs a shared
 * ref corpus through both copies and fails when they disagree.
 *
 * What is deliberately NOT mirrored is the publish query's row eligibility
 * (`kind = 'generated_artifact'`): a preview legitimately shows a user-uploaded
 * image the page references, while publish only materializes generated output.
 * Eligibility here is "has stored bytes, is not soft-deleted, is not the page
 * itself".
 *
 * Pure, no IO.
 */

import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { buildFolderPathsById } from "./folder-path";
import { PROJECT_FILE_PATH_SOURCE_RANK, projectFilePath } from "./project-file-path";

/** Page documents — shipped under their own slug, never pulled in as assets. */
const PAGE_EXT = /\.html?$/i;

const EMPTY_FOLDERS: readonly ProjectFolder[] = [];

/**
 * An attribute value can arrive HTML-escaped and quote-wrapped — a model can
 * write `src="&quot;https://cdn…&quot;"`. Left as-is the `&quot;` prefix hides
 * the scheme and a remote asset gets demanded as a local file. `&amp;` is
 * decoded last so a literal `&amp;quot;` cannot turn into a quote entity on a
 * second pass. Mirrors `unescapeAttributeRef`.
 */
function unescapeAttributeRef(raw: string): string {
  if (!raw.includes("&")) return raw.replace(/^["']+|["']+$/g, "");
  const decoded = raw
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#0*39;/g, "'")
    .replace(/&amp;/gi, "&");
  return decoded.replace(/^["']+|["']+$/g, "");
}

/**
 * Decode the ref exactly once, over the WHOLE ref, before anything inspects it.
 * A ref that is not valid percent-encoding — a literal `%` in a filename,
 * `100%.png` — is kept verbatim rather than dropped. Mirrors `decodeRef`.
 *
 * Decoding first is what makes the classification below safe: `%2Fetc/passwd`
 * becomes root-absolute and `images%2F..%2F..%2Fx` becomes visible traversal,
 * instead of slipping past as an innocent-looking single segment.
 *
 * The one thing removed before decoding is the URL fragment/query: a `%23`/`%3F`
 * is a literal `#`/`?` in a filename, not a delimiter, so `hero%231.png` must
 * stay `hero#1.png` rather than be truncated to `hero`. Mirrors `decodeRef`.
 */
function decodeRef(raw: string): string {
  const unescaped = unescapeAttributeRef(raw);
  const pathSpace = unescaped.split("#")[0]?.split("?")[0] ?? "";
  if (!pathSpace.includes("%")) return pathSpace;
  try {
    return decodeURIComponent(pathSpace);
  } catch {
    return pathSpace;
  }
}

/**
 * Strip a leading `./` and trim. The URL fragment/query are already removed in
 * URL space by `decodeRef`, before decoding, so this must NOT split on `#`/`?`
 * again: a `%23`/`%3F` that decoded into a literal `#`/`?` is part of the
 * filename (`hero#1.png`), and re-splitting here would truncate it. Mirrors
 * `cleanRef`.
 */
function cleanRef(ref: string): string {
  return ref.replace(/^\.\//, "").trim();
}

/**
 * POSIX `normalize` for the refs this resolver sees — browsers have no
 * `node:path`. Collapses `.` and `..`, keeps a leading `..` that escapes the
 * base so `isWithinBase` can reject it, and returns `.` for an empty path.
 */
function normalizePath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." && segments.length > 0 && segments[segments.length - 1] !== "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/") || ".";
}

/** Directory portion of a project-relative path; `.` for a root-level file. */
function dirnamePath(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "." : path.slice(0, index) || ".";
}

/** True when `path` stays inside the project root (no `..` escape). */
function isWithinBase(path: string): boolean {
  return path !== "." && path !== ".." && !path.startsWith("../") && !path.startsWith("/");
}

/** Join the page directory with a page-relative ref. Mirrors `resolveProjectAssetName`. */
function resolveProjectAssetName(pageDir: string, ref: string): string {
  if (!pageDir || pageDir === ".") return normalizePath(ref);
  return normalizePath(`${pageDir}/${ref}`);
}

/**
 * Classify a raw ref and return the cleaned, decoded local path it names, or
 * `null` when it is not a local project asset at all. Mirrors `classifyRef`
 * with `includeRootAbsolute` left at its default.
 *
 * The raw value is trimmed first: it comes from a DOM attribute here rather
 * than a source regex, so whitespace padding is real. That only ever makes the
 * classification below fire on refs it should already have caught — every ref
 * without surrounding whitespace classifies identically to the server.
 */
function localRefPath(reference: string, allowPages = false): string | null {
  const raw = decodeRef(reference.trim());
  if (raw === "" || raw.startsWith("#") || raw.startsWith("//") || raw.startsWith("/")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;

  const ref = cleanRef(raw);
  if (!ref || (!allowPages && PAGE_EXT.test(ref))) return null;
  return ref;
}

/**
 * The project-relative path `reference` names when written inside the document
 * at `pagePath`, or `null` when it is not a local asset or escapes the project
 * root. The same URL→path rule as `resolveProjectFileForHtmlRef`, for callers
 * that address files by path rather than by project-file row.
 */
export function resolveProjectAssetRefPath(reference: string | null | undefined, pagePath: string): string | null {
  if (!reference) return null;
  const ref = localRefPath(reference);
  if (!ref) return null;
  const target = resolveProjectAssetName(dirnamePath(pagePath), ref);
  return isWithinBase(target) ? target : null;
}

/** A project path a document link opens; `folder` when the link was written with a trailing `/`. */
export interface ProjectLinkRef {
  path: string;
  folder: boolean;
}

/**
 * The project path a link (`pipeline.md`, `leads/`, `../index.html#top`) in the
 * document at `pagePath` opens, or `null` when it is not a path inside the
 * project. The same URL→path rule as `resolveProjectAssetRefPath`, except that a
 * link may name a page: navigation, not an asset, so it has no server mirror.
 */
export function resolveProjectLinkRefPath(
  reference: string | null | undefined,
  pagePath: string,
): ProjectLinkRef | null {
  if (!reference) return null;
  // `./` names the document's own folder. The project root has no folder path, so
  // a link to it (`./` at the root, `../` from a top folder) stays text.
  const current = decodeRef(reference.trim());
  if (current === "." || current === "./") {
    const folder = dirnamePath(pagePath);
    return folder === "." ? null : { path: folder, folder: true };
  }
  const ref = localRefPath(reference, true);
  if (!ref) return null;
  const target = resolveProjectAssetName(dirnamePath(pagePath), ref);
  return isWithinBase(target) ? { path: target, folder: ref.endsWith("/") } : null;
}

/** Whether a link names a project path at all, before knowing which document it is written in. */
export function isProjectLinkReference(reference: string | null | undefined): boolean {
  if (!reference) return false;
  const current = decodeRef(reference.trim());
  return current === "." || current === "./" || Boolean(localRefPath(reference, true));
}

/** A preview can only show a file that still has stored bytes of its own. */
function isResolvableAsset(file: ProjectFile, pageFile: ProjectFile): boolean {
  return file.id !== pageFile.id && Boolean(file.storagePath) && !file.deletedAt;
}

/**
 * Resolve `reference` — as written in `pageFile`'s HTML or CSS — to the project
 * file it names, or `null` when it names no local file, escapes the project
 * root, or is ambiguous.
 *
 * `folders` powers the authoritative folder-chain leg of the path precedence;
 * omitting it degrades to the `sourcePath` stamp and legacy name, never throws.
 *
 * Ambiguity is `null`, mirroring `indexSiteAssetRows`: when two files with
 * different stored bytes claim the same path at the same precedence rank,
 * there is no correct answer and guessing one would silently show the wrong
 * asset.
 */
export function resolveProjectFileForHtmlRef(
  reference: string | null | undefined,
  pageFile: ProjectFile,
  files: readonly ProjectFile[] | undefined,
  folders: readonly ProjectFolder[] = EMPTY_FOLDERS,
): ProjectFile | null {
  if (!reference || !files?.length) return null;

  const folderPaths = buildFolderPathsById(folders);
  const target = resolveProjectAssetRefPath(reference, projectFilePath(pageFile, folderPaths).path);
  if (!target) return null;

  let best: { file: ProjectFile; rank: number } | null = null;
  let ambiguous = false;
  for (const file of files) {
    if (!isResolvableAsset(file, pageFile)) continue;
    const resolved = projectFilePath(file, folderPaths);
    if (resolved.path !== target) continue;

    const rank = PROJECT_FILE_PATH_SOURCE_RANK[resolved.source];
    if (!best || rank < best.rank) {
      best = { file, rank };
      ambiguous = false;
      continue;
    }
    // A same-rank claim on the same path is only ambiguous when the two rows
    // are actually different bytes — two rows pointing at one blob are the
    // same asset by any name.
    if (rank === best.rank && file.storagePath !== best.file.storagePath) ambiguous = true;
  }

  if (!best || ambiguous) return null;
  return best.file;
}
