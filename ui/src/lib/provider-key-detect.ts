/**
 * "Got a key? Paste it. We'll figure out the rest." — works out which provider a pasted key or
 * token belongs to from its published prefix, so one field takes all of them. Order matters:
 * `sk-ant-oat01-` (a Claude plan token) and `sk-or-` (OpenRouter) both also start with `sk-`.
 * The key itself never leaves this module except through the save call; `maskProviderKey` is
 * the only form of it that may be shown.
 */

import type { ServerKeyProvider } from "../api/model-access";

export type DetectedProviderKey =
  /** A `claude setup-token` plan token: connects the person's own Claude plan. */
  | { kind: "claude_plan"; key: string }
  /** A server API key, saved for this whole Studio. */
  | { kind: "api_key"; provider: ServerKeyProvider; key: string };

const CLAUDE_PLAN_PREFIX = "sk-ant-oat01-";
/** Shorter than any real key or token: keeps a stray "sk-" word from passing. */
const MIN_KEY_CHARS = 20;
const MAX_KEY_CHARS = 4_096;
/** One token of the characters providers use, nothing else. */
const KEY_PATTERN = /^[A-Za-z0-9_\-.]+$/;
/** `ANTHROPIC_API_KEY=sk-…`, `export OPENAI_API_KEY="sk-…"`, `Bearer sk-…` — what people copy. */
const KEY_WRAPPERS = [/^export\s+/i, /^[A-Z][A-Z0-9_]*\s*[=:]\s*/, /^bearer\s+/i];

/** The pasted text with the wrappers people copy along stripped, or `null` when it isn't one token. */
export function normalizePastedKey(raw: string): string | null {
  let value = raw.trim();
  for (const wrapper of KEY_WRAPPERS) value = value.replace(wrapper, "").trim();
  value = value.replace(/^["'`]|["'`]$/g, "").trim();
  if (value.length < MIN_KEY_CHARS || value.length > MAX_KEY_CHARS || !KEY_PATTERN.test(value)) return null;
  return value;
}

export function detectProviderKey(raw: string): DetectedProviderKey | null {
  const key = normalizePastedKey(raw);
  if (!key) return null;
  if (key.startsWith(CLAUDE_PLAN_PREFIX)) return { kind: "claude_plan", key };
  if (key.startsWith("sk-ant-api")) return { kind: "api_key", provider: "anthropic", key };
  if (key.startsWith("sk-or-")) return { kind: "api_key", provider: "openrouter", key };
  // Any other `sk-ant-` is an Anthropic credential this Studio can't use: never guess OpenAI for it.
  if (key.startsWith("sk-ant-")) return null;
  if (key.startsWith("sk-")) return { kind: "api_key", provider: "openai", key };
  return null;
}

/**
 * A paste into the prompt composer that is only a key: the whole clipboard is one recognised
 * key or token. A prompt that merely mentions `sk-` (or quotes a key inside prose) stays text.
 */
export function detectPastedKeyInPrompt(text: string): DetectedProviderKey | null {
  const trimmed = text.trim();
  if (/\s/.test(trimmed)) return null;
  return detectProviderKey(trimmed);
}

const VISIBLE_PREFIX = /^(sk-ant-oat01-|sk-ant-api\d*-|sk-or-(?:v\d+-)?|sk-(?:proj-|svcacct-|admin-)?)/;

/** `sk-ant-api03-••••••••X4kQ`: the public prefix and the last four characters, never more. */
export function maskProviderKey(key: string): string {
  const prefix = key.match(VISIBLE_PREFIX)?.[1] ?? "";
  return `${prefix}••••••••${key.slice(-4)}`;
}

/** What the person sees named: "Anthropic key", "Claude plan token". */
export function detectedKeyLabel(detected: DetectedProviderKey): string {
  if (detected.kind === "claude_plan") return "Claude plan token";
  return `${PROVIDER_NAMES[detected.provider]} key`;
}

const PROVIDER_NAMES: Record<ServerKeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/** The one line after a key checks out: what it powers, in models people know. */
export const PROVIDER_KEY_READY_COPY: Record<ServerKeyProvider, string> = {
  anthropic: "Opus, Sonnet and Haiku are ready.",
  openai: "GPT and Codex models are ready.",
  openrouter: "Images and video are ready.",
};
