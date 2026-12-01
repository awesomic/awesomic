/**
 * Multi-page site brief types.
 *
 * When a run generates a multi-page site, the payload carries a `site` field
 * with per-page specs + shared navigation. Legacy single-page runs omit this
 * field and fall back to single `index.html` generation.
 *
 * Page slugs are open-ended — the LLM proposes whichever slugs suit the brief
 * (e.g. "donate", "volunteer", "impact"). We only validate slug *format* so it
 * is safe as a filename and URL segment.
 */

/**
 * Allowed slug format: starts with a lowercase letter, then 0-31 more
 * lowercase letters / digits / hyphens. Keeps slugs safe as file/dir names
 * and URL segments (no path traversal, whitespace, unicode, etc.).
 */
export const PAGE_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Branded string alias — slugs are arbitrary, format is the only contract. */
export type PageSlug = string;

export const DEFAULT_PAGE_SLUG: PageSlug = "index";

/** Hard cap to prevent cost explosion on runaway multi-page briefs. */
export const MAX_PAGES_PER_SITE = 12;

export interface PageSpec {
  slug: PageSlug;
  title: string;
  purpose: string;
  sections: string[];
  primaryCta: string;
  copyHints?: string;
}

export interface NavigationSpec {
  header: PageSlug[];
  footer: {
    sections: Record<string, string[]>;
  };
}

export interface SiteBrief {
  pages: PageSpec[];
  navigation: NavigationSpec;
  designConsistency: "strict" | "loose";
}

export function isValidPageSlug(value: unknown): value is PageSlug {
  return typeof value === "string" && PAGE_SLUG_PATTERN.test(value);
}

export function normalizePageSlug(value: unknown): PageSlug {
  return isValidPageSlug(value) ? value : DEFAULT_PAGE_SLUG;
}

export interface SiteManifestPage {
  slug: PageSlug;
  title: string;
  path: string;
  status: "ready" | "missing";
}

/**
 * One slide in a presentation manifest. Slides are ordered by `index`
 * (1-based). The UI uses `index` for keyboard navigation and presenter view.
 *
 * `status`:
 *   - `ready`   — HTML exists on disk, safe to render the iframe.
 *   - `pending` — planned slide slot (from payload.presentation.slideCount) that
 *                 hasn't landed yet. UI renders a shimmer placeholder so the
 *                 user sees the shape of the final deck from t=0.
 *   - `missing` — planned slot stayed absent after the run reached a terminal
 *                 state (`completed` or `failed`), or the slide is absent in a
 *                 merged parent/child revision deck.
 */
export interface PresentationManifestSlide {
  /** 1-based slide index. */
  index: number;
  /** Display title for the slide (e.g. "Agenda", "Stats"). */
  title: string;
  /** Relative path from artifacts/{runId}/ — empty string when status !== "ready". */
  path: string;
  status: "ready" | "pending" | "missing";
}

/** Aspect ratio for a deck. */
export type PresentationAspectRatio = "16:9" | "9:16";

/** Artifact kind emitted by a run. */
export type ArtifactType = "landing_page" | "site" | "presentation";

/**
 * Generation format committed at brief time. Persisted on
 * `runs.payload.presentation.format` and surfaced through the manifest so the
 * canvas can pick the right slide-rendering path WITHOUT relying on
 * sessionStorage chat history (which loses the choice on hard refresh).
 *
 * - `html` — slides are rendered HTML; canvas loads each via iframe.
 * - `pptx` — slides are SlideSpec JSON (`slide.json`); canvas renders via
 *   `SlideSpecPreview`. ShareMenu hides website-shaped exports
 *   (zip / standalone HTML / Claude handoff) for these runs.
 */
export type PresentationFormat = "html" | "pptx";

export interface SiteManifest {
  /** snake_case on the wire — invariant #6. */
  run_id: string;
  phase: string | null;
  pages: SiteManifestPage[];
  /**
   * Kind of artifact. Optional for back-compat — consumers treat `undefined` as
   * `"landing_page"` when `pages.length <= 1` and `"site"` otherwise.
   */
  artifact_type?: ArtifactType;
  /** For presentations: ordered slide list. Omitted for sites/LPs. */
  slides?: PresentationManifestSlide[];
  /** For presentations: aspect ratio. Defaults to `"16:9"` on read. */
  aspect_ratio?: PresentationAspectRatio;
  /**
   * For presentations: planned slide count from the originating run payload.
   * The manifest always emits exactly this many entries in `slides[]` — ready
   * slides plus `pending` placeholder slots so the canvas can render the full
   * shape of the deck from t=0. Omitted for sites/LPs.
   */
  expected_slide_count?: number;
  /**
   * For presentations: format committed at brief time. Defaults to `html` on
   * read when omitted (legacy runs predate this field). Server is the source
   * of truth — read from `runs.payload.presentation.format`.
   */
  presentation_format?: PresentationFormat;
}

/**
 * Validate and normalize a SiteBrief from an untrusted payload (user request body
 * or LLM tool input). Returns a normalized brief, `undefined` when the input is
 * empty, and throws `ValidationError` on malformed shape. Used by both the
 * `POST /agent` request handler and the `/brief/chat` `propose_brief` tool
 * output path so the contract stays identical.
 */
export function validateSiteBrief(raw: unknown, err: (msg: string) => Error): SiteBrief | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    throw err("payload.site must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.pages) || obj.pages.length === 0) {
    throw err("payload.site.pages must be a non-empty array");
  }
  if (obj.pages.length > MAX_PAGES_PER_SITE) {
    throw err(`payload.site.pages exceeds the maximum of ${MAX_PAGES_PER_SITE} pages`);
  }

  const seen = new Set<string>();
  const pages = obj.pages.map((p, idx) => {
    if (!p || typeof p !== "object") {
      throw err(`payload.site.pages[${idx}] must be an object`);
    }
    const page = p as Record<string, unknown>;
    if (!isValidPageSlug(page.slug)) {
      throw err(
        `payload.site.pages[${idx}].slug must match ${PAGE_SLUG_PATTERN.source} (lowercase letters, digits, hyphens; starts with a letter; max 32 chars)`,
      );
    }
    if (seen.has(page.slug)) {
      throw err(`payload.site.pages[${idx}] duplicates slug "${page.slug}"`);
    }
    seen.add(page.slug);
    return {
      slug: page.slug,
      title: typeof page.title === "string" ? page.title : String(page.slug),
      purpose: typeof page.purpose === "string" ? page.purpose : "",
      sections: Array.isArray(page.sections) ? (page.sections.filter((s) => typeof s === "string") as string[]) : [],
      primaryCta: typeof page.primaryCta === "string" ? page.primaryCta : "",
      copyHints: typeof page.copyHints === "string" ? page.copyHints : undefined,
    };
  });

  const navRaw = (obj.navigation as Record<string, unknown> | undefined) ?? {};
  const headerRaw = Array.isArray(navRaw.header) ? navRaw.header : pages.map((p) => p.slug);
  const header = headerRaw.filter(isValidPageSlug);
  const footerRaw = (navRaw.footer as Record<string, unknown> | undefined) ?? {};
  const footerSectionsRaw =
    footerRaw.sections && typeof footerRaw.sections === "object" ? (footerRaw.sections as Record<string, unknown>) : {};
  const footerSections: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(footerSectionsRaw)) {
    if (Array.isArray(v)) {
      footerSections[k] = v.filter((item) => typeof item === "string") as string[];
    }
  }

  const designConsistency = obj.designConsistency === "loose" ? "loose" : "strict";

  return {
    pages,
    navigation: { header, footer: { sections: footerSections } },
    designConsistency,
  };
}
