import type { AgentEventEnvelope } from "../shared/types/events.ts";
import { ProviderSubscriptionTurnError } from "./provider-auth/errors.ts";

export const MAX_RECOVERY_MESSAGES = 30;
export const MAX_RECOVERY_ENTRY_CHARS = 2_000;
export const MAX_RECOVERY_RESERVED_ASSISTANT_CHARS = 10_000;
export const MAX_RECOVERY_CONTEXT_CHARS = 24_000;

export function buildStaleSessionRecoveryPrompt(
  messages: readonly AgentEventEnvelope[],
  currentPrompt: string,
  persistedCurrentPrompt = currentPrompt,
): string {
  return buildFreshSessionTranscriptPrompt(
    messages,
    currentPrompt,
    "Provider resume failed, so this turn is starting in a fresh provider conversation.",
    persistedCurrentPrompt,
  );
}

export function buildFreshSessionTranscriptPrompt(
  messages: readonly AgentEventEnvelope[],
  currentPrompt: string,
  intro = "This turn is starting in a fresh provider conversation after the chat was reset.",
  persistedCurrentPrompt = currentPrompt,
): string {
  const transcript = recentTranscriptMessages(messages, persistedCurrentPrompt);
  if (transcript.length === 0) return currentPrompt;

  return [
    intro,
    "Use this compact retained transcript recap to preserve continuity. It may omit tool output; inspect workspace files for source of truth.",
    "",
    "Recent transcript:",
    ...transcript,
    "",
    "Current user request:",
    currentPrompt,
  ].join("\n");
}

function recentTranscriptMessages(messages: readonly AgentEventEnvelope[], currentPrompt: string): string[] {
  const currentText = currentPrompt.trim();
  const entries = messages
    .filter((message) => message.content.type === "message")
    .map((message) => {
      if (message.content.type !== "message") return null;
      const text = message.content.text.trim();
      if (!text) return null;
      return { role: message.content.role === "assistant" ? "Assistant" : "User", text };
    })
    .filter((entry): entry is { role: "Assistant" | "User"; text: string } => Boolean(entry));

  // Drop the trailing user entry when it is the current prompt — exact match, or a
  // prefix of it. The worker may augment the prompt before retry (e.g. presentation
  // retry context appended as `${raw}\n\n…`), so the persisted raw text is a prefix
  // of `currentText`; without the prefix check the request would appear twice.
  const last = entries.at(-1);
  if (last?.role === "User" && (last.text === currentText || currentText.startsWith(last.text))) {
    entries.pop();
  }

  const lastAssistant = [...entries].reverse().find((entry) => entry.role === "Assistant");
  const recent = entries.slice(-MAX_RECOVERY_MESSAGES);
  if (lastAssistant && !recent.includes(lastAssistant)) {
    recent.shift();
    recent.unshift(lastAssistant);
  }

  const selected = new Map<(typeof entries)[number], string>();
  let totalChars = 0;
  if (lastAssistant && recent.includes(lastAssistant)) {
    const line = `[Assistant] ${truncate(lastAssistant.text, MAX_RECOVERY_RESERVED_ASSISTANT_CHARS)}`;
    selected.set(lastAssistant, line);
    totalChars = line.length;
  }

  for (const entry of recent.toReversed()) {
    if (entry === lastAssistant) continue;
    const line = `[${entry.role}] ${truncate(entry.text, MAX_RECOVERY_ENTRY_CHARS)}`;
    const separatorChars = selected.size === 0 ? 0 : 1;
    if (totalChars + separatorChars + line.length > MAX_RECOVERY_CONTEXT_CHARS) break;
    selected.set(entry, line);
    totalChars += separatorChars + line.length;
  }
  return recent.flatMap((entry) => {
    const line = selected.get(entry);
    return line ? [line] : [];
  });
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

/** The Claude SDK's stale-conversation wording; every provider's stale signal survives sanitization as this. */
export const STALE_PROVIDER_SESSION_MESSAGE = "No conversation found with session ID";

// CLI provider error text is free-form (Codex `ThreadError = { message: string }`,
// OpenCode CLI stderr), so the CLI branch matches the specific "resume a
// thread/conversation/session that no longer exists" shapes and keeps the not-found
// token ADJACENT to the session noun (no clause break). The earlier greedy
// `(not found).*(session)` matched any message that happened to contain both tokens
// — e.g. `ENOENT: no such file … session.log` or `command not found … in session` —
// wrongly nulling a valid thread id and forcing a duplicate, re-billed turn
// (PR #604 review).
const STALE_CLI_SESSION_PATTERNS: readonly RegExp[] = [
  // failed/unable/could not/cannot … resume
  /\b(?:failed|unable|could\s?n[o']?t|cannot|can[o']?t|did\s?n[o']?t)\b[^.\n]{0,20}\bresume\b/,
  // resume … failed
  /\bresumed?\b[^.\n]{0,20}\bfail(?:ed|ure|s)?\b/,
  // <thread|conversation|session> … not found / no longer exists / expired / invalid
  /\b(?:thread|conversation|session)\b[^.\n]{0,40}\b(?:not\s+found|no\s+longer\s+exists?|does\s+not\s+exist|doesn[o']?t\s+exist|expired|is\s+(?:invalid|unknown|gone|stale))\b/,
  // no such / unknown / invalid / expired … <thread|conversation|session>
  /\b(?:no\s+such|unknown|invalid|expired|stale|nonexistent|missing)\s+(?:\w+\s+){0,2}(?:thread|conversation|session)\b/,
];

/**
 * Detect provider "stale conversation" errors that surface after worker restart,
 * server-side session GC, SDK upgrades, or a missing local CLI thread/session file.
 * The cached `provider_session_id` no longer maps to a live conversation; one retry
 * with a null sdkSessionId starts fresh and recovers. `provider` is the session's
 * provider id — the CLI providers (codex, opencode) widen detection beyond the
 * stable Claude SDK phrasing.
 */
export function isStaleSessionError(err: unknown, provider: string): boolean {
  if (err == null) return false;
  // Studio's own typed account failure, not CLI resume prose. Its copy
  // ("Your account session expired") reads like one, and a replay would only
  // meet the same rejected credential again.
  if (err instanceof ProviderSubscriptionTurnError) return false;
  const message = err instanceof Error ? err.message : String(err);
  // Claude SDK stale-conversation error (stable, provider-agnostic phrasing).
  if (message.includes(STALE_PROVIDER_SESSION_MESSAGE)) return true;
  // CLI providers (codex, opencode) emit free-form resume errors; Claude does not.
  if (provider === "claude") return false;
  const lower = message.toLowerCase();
  return STALE_CLI_SESSION_PATTERNS.some((pattern) => pattern.test(lower));
}
