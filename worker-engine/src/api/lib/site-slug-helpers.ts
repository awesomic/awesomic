import { randomUUID } from "node:crypto";
import { isReservedStudioSubdomainSlug } from "@/api/lib/site-domain-helpers.ts";
import { ValidationError } from "@/shared/errors.ts";

export function slugifySiteName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
    // Trim again after slicing: a word boundary falling on position 48 leaves a
    // trailing hyphen, which `validateSiteSlug` rejects with a confusing "must
    // use lowercase letters, numbers, and single hyphens" error for a name the
    // user wrote entirely in letters and spaces. `resolveSiteSlugCollision`
    // already trims after its own slice; this is the one spot that missed it.
    .replace(/-+$/, "");
  if (!slug) throw new ValidationError("site name must contain at least one letter or number");
  return validateSiteSlug(slug);
}

export function isReservedSiteSlug(raw: string): boolean {
  return isReservedStudioSubdomainSlug(raw);
}

export function validateSiteSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (slug.length < 3 || slug.length > 48 || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug)) {
    throw new ValidationError("site slug must use lowercase letters, numbers, and single hyphens");
  }
  if (slug.includes("--")) throw new ValidationError("site slug cannot contain repeated hyphens");
  if (isReservedSiteSlug(slug)) throw new ValidationError("site slug is reserved");
  return slug;
}

export function resolveSiteSlugCollision(base: string, takenSlugs: readonly string[]): string {
  const normalized = validateSiteSlug(base);
  const taken = new Set(takenSlugs.map((slug) => slug.toLowerCase()));
  if (!taken.has(normalized)) return normalized;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const suffixText = `-${suffix}`;
    const stem = normalized.slice(0, 48 - suffixText.length).replace(/-$/g, "");
    const candidate = `${stem}${suffixText}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${normalized.slice(0, 39)}-${randomUUID().slice(0, 8)}`;
}
