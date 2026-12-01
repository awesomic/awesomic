import { posix } from "node:path";

/** Persisted user-message field carrying the open artifact bundle signal. */
export const ARTIFACT_CONTEXT_MESSAGE_FIELD = "artifactContext";
/** POST /agent/message wire field before snake/camel normalization. */
export const ARTIFACT_CONTEXT_WIRE_FIELD = "artifact_context";
const ARTIFACT_CONTEXT_PROMPT_PATH_MAX_CHARS = 1024;

export interface ArtifactContext {
  bundleRoot: string;
  activeFile: string;
}

export function normalizeArtifactContextPath(raw: unknown, options: { allowEmpty: boolean }): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return options.allowEmpty ? "" : null;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || hasControlCharacter(trimmed)) {
    return null;
  }
  const normalized = posix.normalize(trimmed);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function isArtifactContext(value: unknown): value is ArtifactContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  const bundleRoot = normalizeArtifactContextPath(context.bundleRoot, { allowEmpty: true });
  const activeFile = normalizeArtifactContextPath(context.activeFile, { allowEmpty: false });
  if (bundleRoot === null || activeFile === null) return false;
  if (context.bundleRoot !== bundleRoot || context.activeFile !== activeFile) return false;
  return bundleRoot === "" || activeFile.startsWith(`${bundleRoot}/`);
}

/** Extract a valid artifact context from persisted user-message content. */
export function extractPromptArtifactContext(raw: unknown): ArtifactContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const artifactContext = (raw as Record<string, unknown>)[ARTIFACT_CONTEXT_MESSAGE_FIELD];
  return isArtifactContext(artifactContext) ? artifactContext : null;
}

/**
 * Render the open-artifact signal as data, not policy. Context is emitted on
 * fresh and resumed prompt branches so every user turn retains its target.
 */
export function formatArtifactContext(context: ArtifactContext | null | undefined): string[] {
  if (!context) return [];
  const root = quoteArtifactPathForPrompt(context.bundleRoot || ".");
  const activeFile = quoteArtifactPathForPrompt(context.activeFile);
  return [
    "Current artifact context:",
    `- The user currently has the artifact bundle at ${root} open, viewing ${activeFile}.`,
  ];
}

/**
 * Paths are not identifiers: preserve user-defined Unicode and spaces while
 * quoting prompt data so delimiters and control characters cannot become
 * prompt structure. Bound the source path before escaping.
 */
function quoteArtifactPathForPrompt(path: string): string {
  const bounded = Array.from(path).slice(0, ARTIFACT_CONTEXT_PROMPT_PATH_MAX_CHARS).join("");
  return JSON.stringify(bounded)
    .replaceAll("`", "\\u0060")
    .replace(/[\u007f-\u009f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}
