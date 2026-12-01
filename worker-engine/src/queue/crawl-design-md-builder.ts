/**
 * Build the enriched DESIGN.md after a successful Playwright crawl.
 *
 * Distinct from `buildDesignMdFromUrl()` (api/routes/design-md.ts) which
 * runs at HTTP-request time on shallow OG metadata. This builder has
 * access to real getComputedStyle data, the section manifest, and the
 * downloaded logo URLs, so the markdown it produces is a richer brief
 * the agents can actually rely on.
 */

import type { CrawlResult } from "@/lib/url-import/url-crawler.ts";

interface DesignTokensShape {
  colors?: { backgrounds?: string[]; text?: string[] };
  typography?: Array<{ tag: string; fontFamily: string; fontSize: string; fontWeight: string; sample: string }>;
  bodyBackground?: string;
}

interface SectionManifestShape {
  sections?: Array<{
    index: number;
    tag: string;
    headings: string[];
    ctas: string[];
    imageCount: number;
  }>;
}

function safeFirst<T>(arr: T[] | undefined, n: number): T[] {
  return Array.isArray(arr) ? arr.slice(0, n) : [];
}

function joinOrFallback(values: string[], fallback: string): string {
  const cleaned = values.map((v) => v.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned.join(", ") : fallback;
}

export function buildDesignMdFromCrawl(sourceUrl: URL, crawl: CrawlResult): string {
  const tokens = (crawl.designTokens ?? {}) as DesignTokensShape;
  const manifest = (crawl.sectionManifest ?? {}) as SectionManifestShape;

  const title = crawl.title || sourceUrl.hostname;
  const description = crawl.metaDescription || "The source page did not expose a readable meta description.";
  const bgs = safeFirst(tokens.colors?.backgrounds, 6);
  const texts = safeFirst(tokens.colors?.text, 4);
  const typo = safeFirst(tokens.typography, 6);

  const lines: string[] = [
    "# DESIGN.md",
    "",
    "## Source",
    `- URL: ${crawl.finalUrl}`,
    `- Site: ${title}`,
    `- Domain: ${crawl.domain}`,
    `- Summary: ${description}`,
    `- Generated from a full Playwright crawl on ${new Date().toISOString()}.`,
    "",
    "## Brand Identity Snapshot",
    "Captured live from the rendered DOM (post-JS) — these are the actual computed values shipping on the source page.",
  ];

  if (crawl.logoAssets.length > 0) {
    lines.push("- Logos / brand marks (downloaded as strict-reuse assets):");
    for (const logo of crawl.logoAssets) {
      lines.push(`  - ${logo.filename} — from ${logo.url} (detected via ${logo.source})`);
    }
  } else {
    lines.push("- Logos / brand marks: none reliably detected on the source page.");
  }

  lines.push(
    `- Body background: ${tokens.bodyBackground ?? "Not detected."}`,
    `- Background palette: ${joinOrFallback(bgs, "Not detected.")}`,
    `- Text palette: ${joinOrFallback(texts, "Not detected.")}`,
  );

  if (typo.length > 0) {
    lines.push("- Typography (live computed):");
    for (const t of typo) {
      lines.push(`  - ${t.tag}: ${t.fontFamily} · ${t.fontSize} · weight ${t.fontWeight} — "${t.sample}"`);
    }
  } else {
    lines.push("- Typography: not detected.");
  }

  if (Array.isArray(manifest.sections) && manifest.sections.length > 0) {
    lines.push("", "## Section Manifest");
    lines.push("Logical sections detected in scroll order:");
    for (const sec of manifest.sections.slice(0, 12)) {
      const heading = sec.headings[0] ? `"${sec.headings[0]}"` : `<${sec.tag}>`;
      const cta = sec.ctas[0] ? ` · CTA: "${sec.ctas[0]}"` : "";
      lines.push(`  ${sec.index}. ${heading}${cta} · ${sec.imageCount} images`);
    }
  }

  lines.push(
    "",
    "## Reference Fidelity Contract",
    "This DESIGN.md was generated from a full crawl of the source URL. For URL-seeded landing pages, treat the crawled artefacts as authoritative — the clone HTML, design-tokens.json, section-manifest.json, and section screenshots are saved alongside this DESIGN.md and accessible to downstream agents via the project files browser.",
    '- Logos and brand marks listed above are imported as strict-reuse assets — they MUST appear via `<img src="../reference/assets/<filename>">` in the generated HTML, not regenerated through `generate_image`.',
    "- Preserve the source site's recognizable layout rhythm, section order, typography scale, palette, and CTA placement unless the brief explicitly asks for a different direction.",
    "- Quality review compares against the section screenshots; major visual drift is a blocking issue.",
    "",
    "## Brand Direction",
    `Use ${title} as the primary visual reference. Adapt copy and product nouns to the user's brief, but keep brand identity intact.`,
    "",
    "## Voice",
    `Start from this positioning: ${description}`,
    "",
  );

  return `${lines.join("\n")}\n`;
}
