import { posix } from "node:path";
import { PathRefusedError, type ProjectDriveLease, parseProjectDrivePath } from "@/sandbox/project-drive-access.ts";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "@/shared/html-asset-refs.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";

/** Per-path checks run this many at a time when the batched scan could not answer for every path. */
const SINGLE_CHECK_LANES = 8;
/** A refused batch this small is not split further: its paths go to the single checks. */
const MIN_SPLIT_BATCH = 8;
/** At most this many paths are checked one by one; the rest wait for the whole-project refresh. */
const MAX_SINGLE_CHECKS = 40;

/** Pages read per call; a turn that wrote more leaves the rest to the next whole-project refresh. */
const MAX_DRIVE_PAGES_READ = 20;
/** Stylesheets read for their own `url()` assets, per call. */
const MAX_DRIVE_STYLESHEETS_READ = 20;
/** A page or stylesheet bigger than this is not read for its assets. */
const MAX_DRIVE_PAGE_BYTES = 2 * 1024 * 1024;
/** Asset paths checked per call, so one image-heavy page cannot stall the turn's end. */
const MAX_DRIVE_PAGE_ASSET_PATHS = 200;

const HTML_PAGE_RE = /\.html?$/i;
const STYLESHEET_RE = /\.css$/i;

type PageAssetLease = Pick<ProjectDriveLease, "readFiles" | "scan">;

/**
 * Whether the Drive accepts the path exactly as written. A reply's link is model-authored
 * text (`pages//x.html`, `.studio/…`); one refused path would fail a whole batch call.
 */
export function isExactDrivePath(path: string): boolean {
  try {
    return parseProjectDrivePath(path) === path;
  } catch (error) {
    if (error instanceof PathRefusedError) return false;
    throw error;
  }
}

/** A ref relative to the file that holds it, as a project path; null when it leaves the project. */
function projectAssetPath(sourcePath: string, ref: string): string | null {
  if (ref.startsWith("/")) return null;
  const joined = posix.normalize(posix.join(posix.dirname(sourcePath), ref));
  if (joined === "." || joined === ".." || joined.startsWith("../") || posix.isAbsolute(joined)) return null;
  return joined;
}

/**
 * The project files the given pages show — images, styles, media, and the images and fonts
 * their local stylesheets point at — that exist on the Drive as regular files under exactly
 * that name. A page's screenshots are usually made by shell commands, which only the
 * whole-project listing finds, and that listing stops at its caps in a large project:
 * without these paths the page reaches Files but its images do not, and the preview shows
 * alt text. The shared extractors own the URL-to-path decode (exactly once); this only
 * joins each ref to its file's folder. Root-absolute refs are left out: they resolve
 * against a site root, not the project. Two batched reads and one batched scan, however
 * many assets the pages name.
 */
export async function drivePageAssetPaths(
  lease: PageAssetLease,
  candidatePaths: readonly string[],
): Promise<{ assets: string[]; readPages: string[] }> {
  // Candidates come in priority order (the pages the reply shows first); the first pages read win.
  const pages = unique(candidatePaths.filter((path) => HTML_PAGE_RE.test(path) && isExactDrivePath(path))).slice(
    0,
    MAX_DRIVE_PAGES_READ,
  );
  if (pages.length === 0) return { assets: [], readPages: [] };
  const assets = new Set<string>();
  const add = (sourcePath: string, refs: readonly string[]) => {
    for (const ref of refs) {
      if (assets.size >= MAX_DRIVE_PAGE_ASSET_PATHS) return;
      const path = projectAssetPath(sourcePath, ref);
      if (path && isExactDrivePath(path)) assets.add(path);
    }
  };
  for (const [page, html] of await readTexts(lease, pages)) {
    add(page, extractLocalAssetRefs(html, { sourcePath: page }));
  }
  const stylesheets = [...assets].filter((path) => STYLESHEET_RE.test(path)).slice(0, MAX_DRIVE_STYLESHEETS_READ);
  // Stylesheets are a bonus: a failed read keeps the page's own assets.
  for (const [sheet, css] of await readTexts(lease, stylesheets).catch(() => [])) {
    add(sheet, extractLocalCssAssetRefs(css, { sourcePath: sheet }));
  }
  return { assets: await presentRegularFiles(lease, [...assets]), readPages: pages };
}

async function readTexts(lease: PageAssetLease, paths: readonly string[]): Promise<[string, string][]> {
  if (paths.length === 0) return [];
  const bytes = await lease.readFiles(paths.map((path) => ({ path, maxBytes: MAX_DRIVE_PAGE_BYTES })));
  const decoder = new TextDecoder();
  return paths.flatMap((path) => {
    const content = bytes.get(path);
    return content ? [[path, decoder.decode(content)] as [string, string]] : [];
  });
}

/**
 * The paths the Drive holds as regular files under exactly that name. One scan answers for
 * all of them. A batch the Drive refuses for one path (a ref through a linked folder; links
 * are never followed) is split in halves down to small batches, whose paths are checked one by
 * one, so one bad ref never costs the page its other images. Paths a folder-named ref left
 * unanswered (the scan spent its budget, `complete: false`) get the same bounded single checks.
 * Those checks are capped, so a page with several linked refs spread across its images can
 * leave some images to the whole-project refresh.
 */
async function presentRegularFiles(lease: PageAssetLease, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const files = new Set<string>();
  const unanswered: string[] = [];
  // A refused batch is split; each round of halves runs 8 at a time, like the single checks.
  // A small refused batch goes to the single checks, which refuse the linked path alone. The
  // 200-path worst case (a whole linked image folder) costs 63 batch scans in 6 rounds.
  let round: (readonly string[])[] = [paths];
  while (round.length > 0) {
    const next: (readonly string[])[] = [];
    await runInLanes(round, SINGLE_CHECK_LANES, async (batch) => {
      const scan = await lease
        .scan({
          paths: batch,
          ignore: [],
          maxEntries: batch.length * 2,
          maxDirectories: batch.length,
          hashMaxBytes: -1,
        })
        .catch((error) => {
          if (error instanceof PathRefusedError) return null;
          throw error;
        });
      if (!scan) {
        if (batch.length <= MIN_SPLIT_BATCH) unanswered.push(...batch);
        else {
          const half = Math.ceil(batch.length / 2);
          next.push(batch.slice(0, half), batch.slice(half));
        }
        return;
      }
      for (const entry of scan.entries) if (entry.kind === "file") files.add(entry.path);
      if (!scan.complete) unanswered.push(...batch.filter((path) => !files.has(path)));
    });
    round = next;
  }
  await runInLanes(unanswered.slice(0, MAX_SINGLE_CHECKS), SINGLE_CHECK_LANES, async (path) => {
    // A failed check counts as absent: the images already found still go early.
    const one = await lease
      .scan({ paths: [path], ignore: [], maxEntries: 1, maxDirectories: 1, hashMaxBytes: -1 })
      .catch(() => null);
    if (one?.entries.some((entry) => entry.kind === "file" && entry.path === path)) files.add(path);
  });
  return paths.filter((path) => files.has(path));
}

function unique(paths: readonly string[]): string[] {
  return [...new Set(paths)];
}
