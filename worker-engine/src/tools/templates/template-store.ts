/**
 * Template store: provides lookup, listing, and search for landing page template blocks.
 * Reads from statically defined template data.
 */

import { comparisonTemplate } from "./data/comparison.ts";
import { contactTemplate } from "./data/contact.ts";
import { ctaTemplate } from "./data/cta.ts";
import { faqTemplate } from "./data/faq.ts";
import { featuresTemplate } from "./data/features.ts";
import { footerTemplate } from "./data/footer.ts";
import type { TemplateBlock } from "./data/hero.ts";
import { heroTemplate } from "./data/hero.ts";
import { portfolioTemplate } from "./data/portfolio.ts";
import { pricingTemplate } from "./data/pricing.ts";
import { statsTemplate } from "./data/stats.ts";
import { teamTemplate } from "./data/team.ts";
import { testimonialsTemplate } from "./data/testimonials.ts";

export type { TemplateBlock };

/** Summary info returned by list/search (without full HTML). */
export interface TemplateSummary {
  id: string;
  name: string;
  category: string;
  description: string;
  tags: string[];
}

/** All available templates, keyed by id. */
const TEMPLATES: ReadonlyMap<string, TemplateBlock> = new Map([
  [heroTemplate.id, heroTemplate],
  [featuresTemplate.id, featuresTemplate],
  [testimonialsTemplate.id, testimonialsTemplate],
  [ctaTemplate.id, ctaTemplate],
  [footerTemplate.id, footerTemplate],
  [pricingTemplate.id, pricingTemplate],
  [faqTemplate.id, faqTemplate],
  [comparisonTemplate.id, comparisonTemplate],
  [statsTemplate.id, statsTemplate],
  [teamTemplate.id, teamTemplate],
  [portfolioTemplate.id, portfolioTemplate],
  [contactTemplate.id, contactTemplate],
]);

function toSummary(block: TemplateBlock): TemplateSummary {
  return {
    id: block.id,
    name: block.name,
    category: block.category,
    description: block.description,
    tags: block.tags,
  };
}

/**
 * List all available template blocks (summaries without HTML).
 */
export function listTemplates(): TemplateSummary[] {
  return Array.from(TEMPLATES.values()).map(toSummary);
}

/**
 * Get a template by ID. Returns the full block including HTML, or null if not found.
 */
export function getTemplate(id: string): TemplateBlock | null {
  return TEMPLATES.get(id) ?? null;
}

/**
 * Search templates by query string. Matches against name, category, description, and tags.
 * Case-insensitive substring matching.
 */
export function searchTemplates(query: string): TemplateSummary[] {
  const q = query.toLowerCase().trim();
  if (q.length === 0) {
    return listTemplates();
  }

  const results: TemplateSummary[] = [];

  for (const block of TEMPLATES.values()) {
    const searchable = [block.name, block.category, block.description, ...block.tags].join(" ").toLowerCase();

    if (searchable.includes(q)) {
      results.push(toSummary(block));
    }
  }

  return results;
}

/**
 * Get multiple templates by ID in a single call. Returns found templates
 * and lists any IDs that were not found.
 */
export function batchGetTemplates(ids: string[]): { templates: TemplateBlock[]; not_found: string[] } {
  const templates: TemplateBlock[] = [];
  const not_found: string[] = [];

  for (const id of ids) {
    const t = TEMPLATES.get(id);
    if (t) {
      templates.push(t);
    } else {
      not_found.push(id);
    }
  }

  return { templates, not_found };
}

/**
 * Get the total number of templates available.
 */
export function getTemplateCount(): number {
  return TEMPLATES.size;
}
