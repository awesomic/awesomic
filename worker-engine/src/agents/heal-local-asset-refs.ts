import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import type { Logger } from "@/shared/logger.ts";

// Fresh regex per call so matchAll doesn't share lastIndex across files.
function imgSrcRegex(): RegExp {
  return /<img\s[^>]*?\bsrc\s*=\s*(["'])([^"']+)\1/gi;
}
const HTML_FILENAMES = ["index.html", "slide.html"];
const SEARCH_SUBDIRS = ["assets", "images", "videos"] as const;

function isRelativeLocalRef(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (rawUrl.startsWith("data:")) return false;
  if (rawUrl.startsWith("//")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) return false; // http:, https:, file:, …
  return true;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

async function indexPhaseFiles(phaseDir: string): Promise<Map<string, string>> {
  const byBasename = new Map<string, string>();
  for (const sub of SEARCH_SUBDIRS) {
    const dir = join(phaseDir, sub);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const s = await stat(full);
        if (!s.isFile() || s.size === 0) continue;
      } catch {
        continue;
      }
      if (!byBasename.has(name)) byBasename.set(name, `./${sub}/${name}`);
    }
  }
  return byBasename;
}

export interface HealLocalAssetRefsResult {
  filesScanned: number;
  refsScanned: number;
  refsHealed: number;
  refsMissing: number;
}

export interface HealLocalAssetRefsOptions {
  phaseDir: string;
  log: Logger;
}

/**
 * Post-process pass that fixes broken `<img src>` refs in HTML emitted by
 * revision agents. The agent occasionally hallucinates `images/foo.png` when
 * the file actually lives at `assets/foo.png` (or vice-versa). Without this
 * pass, the artifact serves a 404 and the user sees a broken image.
 *
 * Strategy: for each relative `<img src>` that doesn't exist on disk,
 * search sibling subdirs (`assets/`, `images/`, `videos/`) for a file whose
 * basename matches. If exactly one match exists, rewrite the src. Files
 * missing from every candidate dir are left alone and logged.
 *
 * Idempotent — running twice on healed HTML is a no-op.
 */
export async function healLocalAssetRefs(opts: HealLocalAssetRefsOptions): Promise<HealLocalAssetRefsResult> {
  const { phaseDir, log } = opts;
  const result: HealLocalAssetRefsResult = {
    filesScanned: 0,
    refsScanned: 0,
    refsHealed: 0,
    refsMissing: 0,
  };

  const htmlPaths: string[] = [];
  for (const name of HTML_FILENAMES) {
    const p = join(phaseDir, name);
    if (await pathExists(p)) htmlPaths.push(p);
  }
  if (htmlPaths.length === 0) return result;

  const byBasename = await indexPhaseFiles(phaseDir);

  for (const htmlPath of htmlPaths) {
    result.filesScanned += 1;
    const original = await readFile(htmlPath, "utf-8");

    // Map of badRef → goodRef so multi-occurrence rewrites use a single replace pass.
    const rewrites = new Map<string, string>();

    for (const match of original.matchAll(imgSrcRegex())) {
      const raw = match[2];
      if (!raw) continue;
      result.refsScanned += 1;
      if (!isRelativeLocalRef(raw)) continue;

      const normalized = raw.replace(/^\.\//, "");
      const target = join(phaseDir, normalized);
      if (await pathExists(target)) continue; // ref is fine

      const base = basename(posix.normalize(normalized));
      const candidate = byBasename.get(base);
      if (!candidate) {
        result.refsMissing += 1;
        log.warn("heal-local-asset-refs: ref not resolvable", { htmlPath, ref: raw });
        continue;
      }
      if (candidate === raw) continue;
      rewrites.set(raw, candidate);
    }

    if (rewrites.size === 0) continue;

    let rewritten = original;
    for (const [bad, good] of rewrites) {
      const parts = rewritten.split(bad);
      if (parts.length > 1) {
        result.refsHealed += parts.length - 1;
        rewritten = parts.join(good);
      }
    }
    if (rewritten !== original) {
      await writeFile(htmlPath, rewritten);
      log.info("heal-local-asset-refs: rewrote broken refs", { htmlPath, count: rewrites.size });
    }
  }

  return result;
}
