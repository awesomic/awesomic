/**
 * Which agent app started a chat through Studio's MCP connection. The connect
 * grant stores a free-text client label such as "Claude Code (awesomic)"; the
 * brand is read from its name so the UI can show that app's logo.
 */
export type ExternalClientBrand = "claude" | "codex" | "cursor" | "opencode" | "gemini";

const BRAND_PATTERNS: ReadonlyArray<readonly [ExternalClientBrand, RegExp]> = [
  ["claude", /\bclaude\b/i],
  ["codex", /\bcodex\b/i],
  ["cursor", /\bcursor\b/i],
  ["opencode", /\bopen\s*code\b/i],
  ["gemini", /\bgemini\b/i],
];

export function externalClientBrand(clientLabel: string): ExternalClientBrand | null {
  // Only the app name counts: the workspace suffix is free text and may name another app.
  const name = externalClientName(clientLabel);
  return BRAND_PATTERNS.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
}

/** The client's own name, without the workspace suffix: "Claude Code (awesomic)" → "Claude Code". */
export function externalClientName(clientLabel: string): string {
  return clientLabel.replace(/\s*\([^)]*\)\s*$/, "").trim() || clientLabel.trim();
}
