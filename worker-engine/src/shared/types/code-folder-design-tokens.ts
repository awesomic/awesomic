/**
 * Design-token schema for code-folder imports — Solution A, Phase 1.
 *
 * Mirrors the URL flow's `{domain}-design-tokens.json` shape so a
 * code_folder import lands in the prompt as STRUCTURED STYLE LANGUAGE,
 * not raw source bytes. The previous architecture inlined ~50 KB of
 * source code at peak recency-bias position; the LLM pattern-matched
 * its way to a clone of the source app instead of treating the folder
 * as a style reference. See `.agents/code-folder-style-extractor-plan.md`.
 *
 * Schema lives in `shared/types/` so the extractor, the prompt renderer,
 * the tests, and any future quality scorer all share a single source of
 * truth.
 */

/** A single category bucket used by the file catalog and per-cat budgets. */
export type CodeFolderFileCategory =
  | "spec"
  | "config"
  | "styling"
  | "entry"
  | "state"
  | "component"
  | "source"
  | "other";

/** Color usage record. `hex` is normalised to lowercase `#rrggbb`. */
export interface ColorToken {
  /** Lowercase 7-char `#rrggbb`. RGBA / HSLA inputs lose alpha during normalise. */
  hex: string;
  /** Total occurrences across all scanned files. Drives the top-12 ranking. */
  usage_count: number;
  /** Up to 3 distinct file paths that contributed this color. */
  sources: string[];
}

/** Typography token group — families, weights, scale. */
export interface TypographyTokens {
  /** Top 4 font-family declarations by usage. */
  families: Array<{ family: string; usage_count: number }>;
  /**
   * Sorted ascending, deduped px values from `font-size:` / `fontSize:` /
   * Tailwind `text-{size}`. `rem` values are normalised to px (16px base).
   */
  scale_px: number[];
  /** Sorted ascending, deduped numeric weights (named keywords mapped: bold→700). */
  weights: number[];
}

/**
 * Layout shape of the source — fed into the platform-mismatch warning so
 * a desktop landing-page brief doesn't inherit a phone-shaped container
 * from the source folder.
 */
export interface LayoutHints {
  /** All `max-width:` values found in CSS, sorted ascending. */
  max_widths_px: number[];
  /** All `@media (min-width: ...)` breakpoints, sorted ascending. */
  breakpoints_px: number[];
  /** True when source has narrow max-width AND no responsive classes. */
  is_mobile_bound: boolean;
  /** `phone-frame` / `mobile-frame` / `device-frame` className markers. */
  has_phone_frame_class: boolean;
  /** Tailwind responsive prefixes (`sm:` / `md:` / `lg:`) present in JSX. */
  has_responsive_classes: boolean;
}

/** Tells the prompt renderer what stack the user attached. */
export interface FrameworkSignals {
  react: boolean;
  react_native: boolean;
  expo: boolean;
  next: boolean;
  vite: boolean;
  tailwind: boolean;
  styled_components: boolean;
  css_modules: boolean;
}

/**
 * One catalog entry per ticked file. Always present even when the file
 * was binary, oversize, or missing on disk — the agent sees the full
 * filename list and can call `mcp-import.read_import_file` for any
 * specific file it actually needs.
 */
export interface CatalogEntry {
  path: string;
  size_bytes: number;
  category: CodeFolderFileCategory;
}

/**
 * Full extractor output. The prompt renderer flattens this into the
 * markdown block that lands at peak-recency position next to the brief.
 */
export interface CodeFolderDesignTokens {
  source: {
    import_id: string;
    label: string;
    /** Total ticked files in the user's selection. */
    file_count: number;
    /** Files we actually opened (post binary + size + IO filters). */
    files_scanned: number;
  };

  /** Top 12 colors by usage_count desc. */
  colors: ColorToken[];

  typography: TypographyTokens;

  /**
   * Sorted ascending, deduped px values from margin/padding/gap.
   * Capped at 8 most common values so the prompt stays focused.
   */
  spacing_px: number[];

  /** Top 10 short string literals from JSX/HTML (UI copy / labels). */
  voice_samples: string[];

  /**
   * Taxonomy-shaped `KEY: ["a","b","c"]` arrays from data/state files.
   * Capped at 5 keys total so the prompt doesn't drown in unrelated
   * string lists.
   */
  vocabulary: Array<{ key: string; values: string[] }>;

  layout_hints: LayoutHints;

  framework_signals: FrameworkSignals;

  /**
   * Human-readable warnings for the prompt renderer. Includes the
   * platform-mismatch warning, "no tokens extractable" notes, and any
   * per-extractor failures the orchestrator caught.
   */
  warnings: string[];

  /** Always-populated catalog of every ticked file. */
  catalog: CatalogEntry[];
}
