/**
 * Parse a user prompt for explicit page mentions.
 *
 * Returns:
 *   - ALL_PAGES marker when the prompt says "all pages" / "every page"
 *   - Otherwise the set of page slugs mentioned by keyword
 *
 * Empty result means "no explicit target specified".
 *
 * Keep this module tiny and heuristic — we only need to catch obvious cases.
 * Anything ambiguous falls through to the selection/default ladder in the
 * caller.
 */

/**
 * Page slugs are arbitrary strings decided at brief time (e.g. "donate",
 * "volunteer", "services") — this module only needs to recognize a handful
 * of common English keywords for revision-target heuristics. Unrecognized
 * slugs simply fall through to the caller's `availablePageSlugs` default.
 */
export type PageSlug = string;

/** Explicit "all pages" marker — distinguishes from empty/no match. */
export const ALL_PAGES = "__ALL_PAGES__" as const;
export type AllPagesMarker = typeof ALL_PAGES;

/** Keyword → slug mapping. Ordered so more specific matches win first. */
const SLUG_KEYWORDS: Array<{ slug: PageSlug; patterns: RegExp[] }> = [
  {
    slug: "index",
    patterns: [
      /\bhome\s+pages?\b/i,
      /\blanding\s+pages?\b/i,
      /\bindex\s+pages?\b/i,
      /\bmain\s+pages?\b/i,
      /\bhomepage\b/i,
      /\bon\s+(the\s+)?home\b/i,
      /\bon\s+(the\s+)?landing\b/i,
      /\bon\s+(the\s+)?index\b/i,
    ],
  },
  {
    slug: "about",
    patterns: [/\babout\s+pages?\b/i, /\babout\s+us\b/i, /\bon\s+(the\s+)?about\b/i],
  },
  {
    slug: "contact",
    patterns: [/\bcontact\s+pages?\b/i, /\bcontact\s+us\b/i, /\bon\s+(the\s+)?contact\b/i, /\bget\s+in\s+touch\b/i],
  },
  {
    slug: "pricing",
    patterns: [/\bpricing\s+pages?\b/i, /\bplans\s+pages?\b/i, /\bon\s+(the\s+)?pricing\b/i],
  },
  {
    slug: "blog",
    patterns: [/\bblog\s+pages?\b/i, /\bon\s+(the\s+)?blog\b/i],
  },
  {
    slug: "careers",
    patterns: [/\bcareers\s+pages?\b/i, /\bjobs\s+pages?\b/i, /\bon\s+(the\s+)?careers\b/i],
  },
];

/**
 * Conjunction expansion: a prompt like "home and about pages" should detect both.
 * The second keyword ("about") matches the `pages?` pattern; we then look for
 * other slug keywords in the same list clause ("home and … pages") and include
 * them too. Keeps the detector simple while catching the common case.
 */
const CONJUNCTION_LIST_PATTERN =
  /\b(home|landing|index|main|about|contact|pricing|blog|careers|jobs|plans|about\s+us|contact\s+us)(?:\s*,\s*|\s+(?:and|or|\+)\s+)(home|landing|index|main|about|contact|pricing|blog|careers|jobs|plans|about\s+us|contact\s+us)\b/i;

const KEYWORD_TO_SLUG: Record<string, PageSlug> = {
  home: "index",
  homepage: "index",
  landing: "index",
  index: "index",
  main: "index",
  about: "about",
  "about us": "about",
  contact: "contact",
  "contact us": "contact",
  pricing: "pricing",
  plans: "pricing",
  blog: "blog",
  careers: "careers",
  jobs: "careers",
};

const ALL_PAGES_PATTERNS: RegExp[] = [
  /\ball\s+pages\b/i,
  /\bevery\s+page\b/i,
  /\bentire\s+site\b/i,
  /\bwhole\s+site\b/i,
  /\beach\s+page\b/i,
];

export function detectPageMentions(prompt: string): PageSlug[] | AllPagesMarker | null {
  if (!prompt || typeof prompt !== "string") return null;

  // Explicit "all pages" — highest-priority override.
  for (const pat of ALL_PAGES_PATTERNS) {
    if (pat.test(prompt)) return ALL_PAGES;
  }

  const matched = new Set<PageSlug>();
  for (const { slug, patterns } of SLUG_KEYWORDS) {
    if (patterns.some((p) => p.test(prompt))) {
      matched.add(slug);
    }
  }

  // Conjunction fan-out: "home and about pages" should pick up both slugs even
  // though "home" alone lacks its own page-qualifier. Works when at least one
  // slug in the list has matched via the primary patterns above.
  const conjMatch = CONJUNCTION_LIST_PATTERN.exec(prompt);
  if (conjMatch) {
    for (const kw of [conjMatch[1], conjMatch[2]]) {
      if (!kw) continue;
      const slug = KEYWORD_TO_SLUG[kw.toLowerCase().replace(/\s+/g, " ")];
      if (slug) matched.add(slug);
    }
  }

  if (matched.size === 0) return null;
  return [...matched];
}

/**
 * Priority ladder for picking revision targets.
 * 1. Prompt mentions → those slugs (ALL_PAGES → all available)
 * 2. User-selected page → [selection]
 * 3. Default → all available
 */
export function resolveRevisionTargetPages(options: {
  prompt: string;
  selectedPageSlug: PageSlug | null;
  availablePageSlugs: PageSlug[];
}): PageSlug[] {
  const { prompt, selectedPageSlug, availablePageSlugs } = options;

  const mentions = detectPageMentions(prompt);

  if (mentions === ALL_PAGES) return availablePageSlugs;

  if (Array.isArray(mentions) && mentions.length > 0) {
    // Only return slugs that actually exist in the site
    return mentions.filter((s) => availablePageSlugs.includes(s));
  }

  if (selectedPageSlug && availablePageSlugs.includes(selectedPageSlug)) {
    return [selectedPageSlug];
  }

  return availablePageSlugs;
}
