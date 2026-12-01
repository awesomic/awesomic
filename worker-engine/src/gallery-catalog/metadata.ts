import { ValidationError } from "@/shared/index.ts";

const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
/**
 * Mirrors the `gallery_items_metadata_shape` CHECK (`length(metadata::text) <= 8192`,
 * migration 288). The cabinet form's description budget
 * (ui/src/components/gallery/submission-form.tsx) stays under this number.
 */
const MAX_METADATA_BYTES = 8192;

/**
 * jsonb prints numbers positionally (1e21 -> 1000000000000000000000) where
 * JSON uses an exponent, so measure an exponent number as a string of zeros
 * at least as long as its positional form.
 */
function measurePositionalNumber(_key: string, value: unknown): unknown {
  if (typeof value !== "number") return value;
  const [mantissa = "", exponent] = String(value).split("e");
  return exponent === undefined ? value : "0".repeat(mantissa.length + Math.abs(Number(exponent)) + 1);
}

/**
 * An upper bound on `length(metadata::text)` in PostgreSQL. jsonb's text form
 * adds a space after every `:` and `,`; one-space indentation adds at least as
 * much (a space after `:`, a newline plus indent after `,`). The CHECK counts
 * characters, and UTF-8 bytes are never fewer than characters. So anything
 * this accepts also passes the database constraint.
 */
function metadataTextLengthBound(metadata: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(metadata, measurePositionalNumber, 1), "utf8");
}

function parseGalleryJsonb(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function readGalleryTagsJsonb(raw: unknown): string[] {
  const value = parseGalleryJsonb(raw);
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : [];
}

export function readGalleryMetadataJsonb(raw: unknown): Record<string, unknown> | null {
  const value = parseGalleryJsonb(raw);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The one spelling rule for a tag: what the write routes store and what the
 * public `?tag=` filter looks up, so a filter always hits the stored form.
 */
export function normalizeGalleryTag(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function normalizeGalleryTags(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > MAX_TAGS)
    throw new ValidationError("tags must contain at most 32 values", { tags: "invalid" });
  const tags = input.map((value) => {
    if (typeof value !== "string") throw new ValidationError("tags must be strings", { tags: "invalid" });
    const tag = normalizeGalleryTag(value);
    if (!tag || tag.length > MAX_TAG_LENGTH)
      throw new ValidationError("tag must be 1-64 characters", { tags: "invalid" });
    return tag;
  });
  return [...new Set(tags)];
}

export function validateGalleryMetadata(input: unknown): Record<string, unknown> | null {
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input))
    throw new ValidationError("metadata must be an object", { metadata: "invalid" });
  const metadata = input as Record<string, unknown>;
  if (metadataTextLengthBound(metadata) > MAX_METADATA_BYTES) {
    throw new ValidationError("metadata exceeds 8192 bytes", { metadata: "too large" });
  }
  return metadata;
}
