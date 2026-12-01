/**
 * Public entry — `extractCodeFolderTokens(imp, importsRoot)`.
 *
 * Replaces `briefForCodeFolder` (the legacy inliner) when the
 * `IMPORTS_CODE_FOLDER_MODE=tokens` flag is on. Reads the user's ticked
 * files off disk once, builds a `ScannedFile[]` snapshot, and runs each
 * pure sub-extractor against it. Per-extractor errors are swallowed
 * (logged + that token group becomes empty) so a buggy extractor can't
 * fail the whole brief.
 *
 * Output is a `CodeFolderDesignTokens` object. The caller wraps it via
 * `renderPromptBlock` to get the markdown that lands in the prompt.
 */

import { readFile, stat } from "node:fs/promises";
import { createLogger } from "@/shared/logger.ts";
import type {
  CatalogEntry,
  CodeFolderDesignTokens,
  CodeFolderFileCategory,
} from "@/shared/types/code-folder-design-tokens.ts";
import type { ImportRow } from "@/shared/types/imports.ts";
import { classifyFile, isBinaryByExtension } from "../file-classify.ts";
import { resolveImportFilePathUnder } from "../import-paths.ts";
import { extractColors } from "./colors.ts";
import { extractFrameworkSignals } from "./framework-signals.ts";
import { extractLayoutHints } from "./layout-hints.ts";
import { extractSpacing } from "./spacing.ts";
import { extractTailwindConfig } from "./tailwind-config.ts";
import { EXTRACT_TIMEOUT_MS, MAX_SCAN_BYTES_PER_FILE, type ScannedFile } from "./types.ts";
import { extractTypography } from "./typography.ts";
import { extractVocabulary } from "./vocabulary.ts";
import { extractVoiceSamples } from "./voice.ts";

const log = createLogger("code-folder-extract");

/** Wraps `extractCodeFolderTokens` with a wall-clock timeout. */
export async function extractCodeFolderTokens(imp: ImportRow, importsRoot: string): Promise<CodeFolderDesignTokens> {
  return await Promise.race([extractInner(imp, importsRoot), timeoutSignal<CodeFolderDesignTokens>(imp)]);
}

async function extractInner(imp: ImportRow, importsRoot: string): Promise<CodeFolderDesignTokens> {
  const filesPayload = readFilesFromPayload(imp);

  const catalog: CatalogEntry[] = filesPayload.map((f) => ({
    path: f.path,
    size_bytes: f.size,
    category: classifyFile(f.path),
  }));

  const scanned = await scanFiles(filesPayload, importsRoot, imp.id);

  // Run sub-extractors. Each is wrapped so a single throw can't poison
  // the whole result. Tailwind config feeds into colors as extra palette.
  const warnings: string[] = [];

  const tailwindColors = safeRun("tailwind-config", () => extractTailwindConfig(scanned), {}, warnings);
  const colors = safeRun("colors", () => extractColors(scanned, { extraTailwindColors: tailwindColors }), [], warnings);
  const typography = safeRun(
    "typography",
    () => extractTypography(scanned),
    { families: [], scale_px: [], weights: [] },
    warnings,
  );
  const spacing = safeRun("spacing", () => extractSpacing(scanned), [], warnings);
  const voice_samples = safeRun("voice", () => extractVoiceSamples(scanned), [], warnings);
  const vocabulary = safeRun("vocabulary", () => extractVocabulary(scanned), [], warnings);
  const layout_hints = safeRun(
    "layout-hints",
    () => extractLayoutHints(scanned),
    {
      max_widths_px: [],
      breakpoints_px: [],
      is_mobile_bound: false,
      has_phone_frame_class: false,
      has_responsive_classes: false,
    },
    warnings,
  );
  const framework_signals = safeRun(
    "framework-signals",
    () => extractFrameworkSignals(scanned),
    {
      react: false,
      react_native: false,
      expo: false,
      next: false,
      vite: false,
      tailwind: false,
      styled_components: false,
      css_modules: false,
    },
    warnings,
  );

  // Synthesise high-level warnings on top of per-extractor failures.
  if (
    layout_hints.is_mobile_bound ||
    framework_signals.react_native ||
    framework_signals.expo ||
    layout_hints.has_phone_frame_class
  ) {
    warnings.push(
      "Source folder appears mobile-bound (react-native / phone-frame container / narrow max-width). Use ONLY the tokens above; do NOT inherit the source's narrow layout. RE-COMPOSE for the brief's medium (desktop landing page = wider containers, multi-column sections, responsive breakpoints).",
    );
  }
  if (
    colors.length === 0 &&
    typography.families.length === 0 &&
    typography.scale_px.length === 0 &&
    spacing.length === 0
  ) {
    warnings.push(
      "No core design tokens (colors, typography, spacing) extracted from this folder. The catalog below names every file — call `mcp-import.read_import_file` to inspect any specific file you need.",
    );
  }

  return {
    source: {
      import_id: imp.id,
      label: imp.label,
      file_count: catalog.length,
      files_scanned: scanned.filter((f) => f.body !== null).length,
    },
    colors,
    typography,
    spacing_px: spacing,
    voice_samples,
    vocabulary,
    layout_hints,
    framework_signals,
    warnings,
    catalog,
  };
}

async function scanFiles(
  filesPayload: Array<{ path: string; size: number }>,
  importsRoot: string,
  importId: string,
): Promise<ScannedFile[]> {
  const out: ScannedFile[] = [];
  for (const f of filesPayload) {
    const category: CodeFolderFileCategory = classifyFile(f.path);
    if (isBinaryByExtension(f.path)) {
      out.push({ path: f.path, size_bytes: f.size, category, body: null });
      continue;
    }
    if (f.size > MAX_SCAN_BYTES_PER_FILE) {
      out.push({ path: f.path, size_bytes: f.size, category, body: null });
      continue;
    }
    let target: string;
    try {
      target = resolveImportFilePathUnder(importsRoot, importId, f.path);
    } catch (err) {
      // Manifest path escapes the import dir — refuse the read, surface
      // an empty body. Catalog still carries the path so the agent sees
      // it was declared but unreadable.
      log.warn("scan-file rejected (path escapes import dir)", {
        import_id: importId,
        path: f.path,
        error: err instanceof Error ? err.message : String(err),
      });
      out.push({ path: f.path, size_bytes: f.size, category, body: null });
      continue;
    }
    try {
      const stats = await stat(target);
      if (!stats.isFile()) {
        out.push({ path: f.path, size_bytes: f.size, category, body: null });
        continue;
      }
      const body = await readFile(target, "utf-8");
      out.push({ path: f.path, size_bytes: f.size, category, body });
    } catch (err) {
      log.warn("scan-file unreadable", {
        import_id: importId,
        path: f.path,
        error: err instanceof Error ? err.message : String(err),
      });
      out.push({ path: f.path, size_bytes: f.size, category, body: null });
    }
  }
  return out;
}

function readFilesFromPayload(imp: ImportRow): Array<{ path: string; size: number }> {
  const payload = imp.payload as Record<string, unknown>;
  if (!Array.isArray(payload.files)) return [];
  return (payload.files as Array<{ path: string; size: number }>) ?? [];
}

function safeRun<T>(name: string, fn: () => T, fallback: T, warnings: string[]): T {
  try {
    return fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("sub-extractor failed", { extractor: name, error: msg });
    warnings.push(`${name} extractor failed (${msg}); proceeding without that token group`);
    return fallback;
  }
}

function timeoutSignal<T>(imp: ImportRow): Promise<T> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => {
      log.warn("extract-code-folder timed out", { import_id: imp.id, limit_ms: EXTRACT_TIMEOUT_MS });
      reject(new Error(`code-folder token extraction timed out after ${EXTRACT_TIMEOUT_MS}ms`));
    }, EXTRACT_TIMEOUT_MS).unref?.();
  });
}
