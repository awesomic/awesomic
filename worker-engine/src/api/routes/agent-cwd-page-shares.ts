/**
 * What a publicly shared page makes public beside it: the stylesheets, media
 * and scripts it actually loads, wherever they sit in the project. A page at
 * `pages/social.html` loading `../assets/site.css`, or `social-pack.html`
 * loading `images/hero.jpg`, shows the same to an anonymous visitor as to its
 * owner. Nothing the page does not load becomes public.
 *
 * The set comes from the Trends freeze walk, so a shared page and its Trends
 * copy always carry the same files, narrowed to the extensions any shared page
 * may expose (`isPublicIndexAssetPath`).
 */

import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { walkPageDependencies } from "@/gallery-publish/preflight.ts";
import { createLogger } from "@/shared/logger.ts";
import { isPublicIndexAssetPath } from "@/shared/public-page-assets.ts";
import { realPathInside } from "./agent-cwd-paths.ts";

const log = createLogger("agent-cwd-page-shares");

/** A project file's text, or null when it cannot be read. */
export type ReadProjectText = (path: string) => Promise<string | null>;

/** The largest page, stylesheet or script the walk reads; a larger one is not scanned. */
export const SHARED_PAGE_TEXT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The most files and bytes one session's walk reads across all its shared
 * pages. An anonymous asset request can start a walk, so its total work is
 * bounded whatever the project holds; a walk that runs out fails closed — the
 * files it did not reach stay private — and says so in the log.
 */
export const SHARED_PAGES_WALK_MAX_FILES = 1000;
export const SHARED_PAGES_WALK_MAX_BYTES = 64 * 1024 * 1024;

/** Long enough that a page's twenty images walk it once, short enough that an edit shows up at once. */
const PAGE_LOADS_TTL_MS = 15_000;
const PAGE_LOADS_MAX_SESSIONS = 500;
const NOTHING: ReadonlySet<string> = new Set();

function isPagePath(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext === ".html" || ext === ".htm";
}

async function walkSharedPages(
  sessionId: string,
  pages: readonly string[],
  readText: ReadProjectText,
): Promise<ReadonlySet<string>> {
  // One budget for the whole session; a stylesheet several pages share is read once.
  const texts = new Map<string, Promise<string | null>>();
  let files = 0;
  let bytes = 0;
  let exhausted = false;
  const budgetedRead: ReadProjectText = (path) => {
    const known = texts.get(path);
    if (known) return known;
    if (files >= SHARED_PAGES_WALK_MAX_FILES || bytes >= SHARED_PAGES_WALK_MAX_BYTES) {
      exhausted = true;
      return Promise.resolve(null);
    }
    files += 1;
    const text = readText(path).then((value) => {
      bytes += value === null ? 0 : Buffer.byteLength(value);
      return value;
    });
    texts.set(path, text);
    return text;
  };

  const loads = new Set<string>();
  for (const page of pages) {
    const html = await budgetedRead(page);
    if (html === null) continue;
    // A script's literals are hints the freeze keeps only when the file exists;
    // here a hint naming no file makes nothing readable, so existence is moot.
    const walk = await walkPageDependencies({ readText: budgetedRead, exists: async () => true }, page, html);
    for (const path of walk.files) if (isPublicIndexAssetPath(path)) loads.add(path);
  }
  if (exhausted) {
    log.warn("shared page walk ran out of budget; unreached files stay private", {
      session_id: sessionId,
      shared_pages: pages.length,
      files_read: files,
      bytes_read: bytes,
    });
  }
  return loads;
}

/**
 * The files a session's shared pages load, walked once per session and set of
 * shared pages and remembered briefly. Sharing or un-sharing a page changes the
 * set, so it takes effect on the next request.
 */
export function createSharedPageLoads(): (
  sessionId: string,
  sharedPaths: readonly string[],
  readText: ReadProjectText,
) => Promise<ReadonlySet<string>> {
  const remembered = new Map<string, { expiresAt: number; pagesKey: string; loads: Promise<ReadonlySet<string>> }>();
  return (sessionId, sharedPaths, readText) => {
    const pages = sharedPaths.filter(isPagePath).sort();
    if (pages.length === 0) return Promise.resolve(NOTHING);
    const pagesKey = pages.join("\0");
    const now = Date.now();
    const hit = remembered.get(sessionId);
    remembered.delete(sessionId);
    if (hit && hit.expiresAt > now && hit.pagesKey === pagesKey) {
      remembered.set(sessionId, hit);
      return hit.loads;
    }
    // A walk that throws loads nothing, so it shares nothing.
    const loads = walkSharedPages(sessionId, pages, readText).catch(() => NOTHING);
    remembered.set(sessionId, { expiresAt: now + PAGE_LOADS_TTL_MS, pagesKey, loads });
    for (const oldest of remembered.keys()) {
      if (remembered.size <= PAGE_LOADS_MAX_SESSIONS) break;
      remembered.delete(oldest);
    }
    return loads;
  };
}

/**
 * Read a host-folder file's text for the walk, confined to the session folder.
 * A missing, escaping or oversized file reads as null: it adds nothing to what
 * the page shares.
 */
export async function readHostProjectText(cwdPath: string, relPath: string): Promise<string | null> {
  try {
    const target = await realPathInside(cwdPath, resolve(cwdPath, relPath));
    const info = await stat(target);
    if (!info.isFile() || info.size > SHARED_PAGE_TEXT_MAX_BYTES) return null;
    return await readFile(target, "utf-8");
  } catch {
    return null;
  }
}
