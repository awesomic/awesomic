const CONNECT_TOKEN_PATTERN = /\baw(?:sk|at|rt|ac)_[A-Za-z0-9_-]{20,}/g;
const CONNECT_TOKEN_REDACTION = "[REDACTED_CONNECT_TOKEN]";

export function scrubConnectTokens(text: string): string {
  return text.replace(CONNECT_TOKEN_PATTERN, CONNECT_TOKEN_REDACTION);
}

/**
 * Scrub a requested code-point window while matching against surrounding
 * context. A credential that starts just before or ends just after the
 * requested range is therefore replaced instead of leaking a partial token.
 */
export function scrubConnectTokenWindow(text: string, start: number, length: number): string {
  const characters = Array.from(text);
  const end = Math.min(start + length, characters.length);
  const matches: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(CONNECT_TOKEN_PATTERN)) {
    const utf16Start = match.index;
    const value = match[0];
    if (utf16Start === undefined || !value) continue;
    const matchStart = Array.from(text.slice(0, utf16Start)).length;
    matches.push({ start: matchStart, end: matchStart + Array.from(value).length });
  }

  const output: string[] = [];
  let cursor = start;
  for (const match of matches) {
    if (match.end <= start || match.start >= end) continue;
    const plainEnd = Math.max(cursor, Math.min(match.start, end));
    output.push(characters.slice(cursor, plainEnd).join(""), CONNECT_TOKEN_REDACTION);
    cursor = Math.min(Math.max(cursor, match.end), end);
  }
  output.push(characters.slice(cursor, end).join(""));
  return output.join("");
}
