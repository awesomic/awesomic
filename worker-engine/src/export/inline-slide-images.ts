/**
 * Inline relative image src in a SlideSpec to data: URLs.
 *
 * The sidecar's `render.py _add_image` only accepts `data:` URLs (network
 * isolation by design). The native-PPTX agent emits SlideSpec JSON with
 * relative paths into the slide's phase dir (e.g. "images/img-abc.jpg") —
 * the imagegen MCP saved them there. This helper reads each image from disk,
 * base64-encodes it, and replaces the spec's `src` with a data: URL so the
 * sidecar can embed it.
 *
 * Pure-ish: takes a slide and its phase dir, returns a new slide with
 * inlined images. Missing-file paths are dropped from the output spec
 * (logging-and-skip mirrors the sidecar's per-element resilience).
 *
 * Tested in `__tests__/inline-slide-images.test.ts`.
 */

import { closeSync, openSync } from "node:fs";
import { extname } from "node:path";
import { DIRECTORY_OPEN_FLAGS, readFileAtBounded } from "@/agent/directory-fd.ts";
import { createLogger } from "@/shared/logger.ts";
import type { SlideSpec } from "./pptx-sidecar-client.ts";

const log = createLogger("inline-slide-images");

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function mimeFor(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isRemote(src: string): boolean {
  return /^https?:\/\//i.test(src);
}

function isDataUrl(src: string): boolean {
  return src.startsWith("data:");
}

/**
 * Per-image cap. Above this we drop the image (skip-on-overflow) — a single
 * pathological asset shouldn't fail the whole deck. Shared with the editable
 * PPTX path in `slide-spec-builder.ts` through `readConfinedImage`.
 */
const MAX_PER_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * The one confined image reader for exports. Opens `root` as a directory fd
 * and reads `relPath` through `readFileAtBounded`: no symlink on any segment
 * (a symlinked root is refused too), no hard links, regular files only, at
 * most 5 MiB, `..`/absolute/NUL paths rejected. Returns null (never throws)
 * on any refusal.
 */
export async function readConfinedImage(
  root: string,
  relPath: string,
): Promise<{ bytes: Buffer; mime: string } | null> {
  let rootFd: number | null = null;
  try {
    // `./images/a.png` and `images//a.png` name the same file: drop `.` and empty segments before the
    // bounded reader, which refuses them. `..`, absolute paths and NUL stay refused by that reader.
    const canonical = relPath.startsWith("/")
      ? relPath
      : relPath
          .split(/[\\/]/)
          .filter((segment) => segment !== "" && segment !== ".")
          .join("/");
    rootFd = openSync(root, DIRECTORY_OPEN_FLAGS);
    const bytes = readFileAtBounded(rootFd, canonical, MAX_PER_IMAGE_BYTES);
    if (!bytes) {
      log.warn("readConfinedImage: refused or unreadable image", { root, rel_path: relPath });
      return null;
    }
    return { bytes, mime: mimeFor(relPath) };
  } catch (err) {
    log.warn("readConfinedImage: failed to read image", {
      root,
      rel_path: relPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
}

/**
 * Whole-deck cap on inlined image bytes. Above this we throw with code
 * `export_too_large` → route maps to HTTP 413. Sized to stay safely under
 * the sidecar's 50 MB body cap with headroom for JSON envelope and text /
 * rect elements. Counts post-base64 (the bytes actually shipped to sidecar).
 */
const MAX_TOTAL_INLINED_BYTES = 40 * 1024 * 1024;

export class InlinedImagesTooLargeError extends Error {
  readonly code = "export_too_large" as const;
  constructor(totalBytes: number, capBytes: number) {
    super(
      `Inlined image bytes exceed the export cap (${totalBytes} > ${capBytes}). Drop large images or reduce slide count.`,
    );
    this.name = "InlinedImagesTooLargeError";
  }
}

/**
 * Per-spec inlining state shared across `inlineSlideImages` calls within a
 * single export. Pass the SAME `BudgetCounter` to every slide so the cap
 * applies to the deck total, not per slide.
 */
export interface BudgetCounter {
  totalBytes: number;
}

export function newBudgetCounter(): BudgetCounter {
  return { totalBytes: 0 };
}

/**
 * Read a slide's image references off disk and inline them as data: URLs.
 *
 * `phaseDir` is the run's phase directory (where the agent wrote slide.json
 * + the `images/` subdir). Relative `src` values resolve against it through
 * `readConfinedImage` — traversal, symlink escapes, absolute paths and
 * oversize files are dropped and logged.
 *
 * Behaviour by `src` shape:
 * - `data:...`           → pass through unchanged (already inlined)
 * - `https?://...`       → pass through unchanged (sidecar will reject;
 *                          worker should normalize before posting)
 * - `images/foo.jpg`     → resolve against phaseDir, read, encode
 * - absolute path        → dropped
 */
export async function inlineSlideImages(spec: SlideSpec, phaseDir: string, budget?: BudgetCounter): Promise<SlideSpec> {
  const out: SlideSpec["elements"] = [];

  for (const el of spec.elements) {
    if (!el || typeof el !== "object" || (el as { type?: unknown }).type !== "image") {
      out.push(el);
      continue;
    }
    const imgEl = el as unknown as { src?: unknown } & Record<string, unknown>;
    const src = typeof imgEl.src === "string" ? imgEl.src : "";
    if (!src) {
      // Image with no src — drop, sidecar would skip anyway.
      continue;
    }
    if (isDataUrl(src) || isRemote(src)) {
      out.push(el);
      continue;
    }

    // Relative paths only; absolute ones are refused by readConfinedImage.
    const image = await readConfinedImage(phaseDir, src);
    if (!image) {
      log.warn("inline-slide-images: image refused or unreadable, dropping", { phase_dir: phaseDir, src });
      continue;
    }

    const dataUrl = `data:${image.mime};base64,${image.bytes.toString("base64")}`;
    // Whole-deck cap — fail loud (413) instead of letting the sidecar
    // reject the whole render with a less actionable error.
    if (budget) {
      budget.totalBytes += dataUrl.length;
      if (budget.totalBytes > MAX_TOTAL_INLINED_BYTES) {
        throw new InlinedImagesTooLargeError(budget.totalBytes, MAX_TOTAL_INLINED_BYTES);
      }
    }
    out.push({ ...(el as unknown as Record<string, unknown>), src: dataUrl } as SlideSpec["elements"][number]);
  }

  return { ...spec, elements: out };
}
