export const MEMORY_CATEGORIES = ["preferences", "profile", "topics"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MAX_ITEM_BYTES = 2 * 1024;

export function canonicalizeMemoryContent(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (character) =>
      character === "\n" || character === "\t" ? character : "",
    )
    .trim();
}
