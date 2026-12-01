/** One run of a message's text: plain prose, or an `@Name` that names a mentioned person. */
export type MentionSegment = { kind: "text"; text: string } | { kind: "mention"; text: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits text into prose and `@Name` runs for the people the message mentions. Longer names win
 * ("@Maya Marketer" over "@Maya"), a match must not run into a following letter or digit, and
 * names that are not in the message's mention list stay plain text.
 */
export function splitMentions(text: string, names: readonly string[]): MentionSegment[] {
  const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!unique.length || !text.includes("@")) return [{ kind: "text", text }];
  const pattern = new RegExp(`@(?:${unique.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`, "gu");
  const segments: MentionSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ kind: "text", text: text.slice(last, start) });
    segments.push({ kind: "mention", text: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments.length ? segments : [{ kind: "text", text }];
}
