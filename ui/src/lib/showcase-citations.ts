/**
 * `showcase:<category>` tokens the agent writes when it answers "what can you
 * do?": a paragraph that holds only these tokens renders as a row of live
 * gallery examples (`ShowcaseExampleRow`). The categories mirror
 * `SHOWCASE_CATEGORY_SLUGS` in `worker-engine/src/agent/product-questions-prompt.ts`,
 * pinned by `showcase-citations.test.ts`.
 */
export const SHOWCASE_CATEGORY_SLUGS = [
  "landing-page",
  "presentations",
  "videos",
  "branding",
  "social-media",
  "emails",
  "ads",
  "apps",
] as const;

export type ShowcaseCategory = (typeof SHOWCASE_CATEGORY_SLUGS)[number];

/** A row never shows more examples than this. */
export const SHOWCASE_ROW_MAX = 3;

const SHOWCASE_TOKEN = /^showcase:([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const SHOWCASE_CATEGORY_SET: ReadonlySet<string> = new Set(SHOWCASE_CATEGORY_SLUGS);

function isShowcaseCategory(value: string): value is ShowcaseCategory {
  return SHOWCASE_CATEGORY_SET.has(value);
}

/**
 * The categories a paragraph asks to show, when the paragraph is nothing but
 * showcase tokens (separated by spaces or commas). Unknown categories are
 * dropped, so a paragraph of only unknown ones returns an empty row; any other
 * text in the paragraph returns null and the paragraph renders as prose.
 */
export function parseShowcaseParagraph(text: string): ShowcaseCategory[] | null {
  const parts = text
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (parts.length === 0) return null;
  const categories: ShowcaseCategory[] = [];
  for (const part of parts) {
    const match = SHOWCASE_TOKEN.exec(part);
    if (!match) return null;
    const slug = match[1] ?? "";
    if (isShowcaseCategory(slug) && !categories.includes(slug)) categories.push(slug);
  }
  return categories.slice(0, SHOWCASE_ROW_MAX);
}
