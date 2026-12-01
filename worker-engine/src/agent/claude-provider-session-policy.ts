import type { AgentProviderId } from "@/shared/types/events.ts";

/** Provider-options key binding one persisted Claude thread to the model that authored it. */
export const PROVIDER_SESSION_MODEL_OPTION = "studio_provider_session_model";

const CLAUDE_MODELS_BEFORE_FABLE_5_1 = [
  "claude-fable-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-8[1m]",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
] as const;

/**
 * Thread-authoring model → the Claude models that cannot read its thinking
 * blocks. Fable 5.2 reads every Claude model's blocks, and no other model reads
 * its blocks (the Fable 5.2 migration guide). Fable 5.1 blocks are unreadable
 * to every older model; Opus 5.5 reads no Fable blocks at all; Opus 5.5 blocks
 * are readable only by Fable 5.1 and Fable 5.2. Sonnet 5.5 reads no Opus 5/5.5
 * or Fable blocks, and only Opus 5.5 and Fable 5.2 read its blocks. Haiku 5.5
 * blocks are model-bound too and only Fable 5.2 reads them, so every other
 * current model starts fresh.
 */
const MODELS_THAT_CANNOT_READ_THREAD: Readonly<Record<string, ReadonlySet<string>>> = {
  "claude-fable-5-2": new Set([
    ...CLAUDE_MODELS_BEFORE_FABLE_5_1,
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]),
  "claude-fable-5-1": new Set([
    ...CLAUDE_MODELS_BEFORE_FABLE_5_1,
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]),
  "claude-fable-5": new Set(["claude-opus-5-5", "claude-sonnet-5-5"]),
  "claude-opus-5": new Set(["claude-sonnet-5-5"]),
  "claude-opus-5-5": new Set([...CLAUDE_MODELS_BEFORE_FABLE_5_1, "claude-sonnet-5-5", "claude-haiku-5-5"]),
  "claude-sonnet-5-5": new Set([...CLAUDE_MODELS_BEFORE_FABLE_5_1, "claude-fable-5-1", "claude-haiku-5-5"]),
  "claude-haiku-5-5": new Set([
    ...CLAUDE_MODELS_BEFORE_FABLE_5_1,
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
  ]),
};

export function providerSessionModelFromOptions(raw: unknown): string | null {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = (parsed as Record<string, unknown>)[PROVIDER_SESSION_MODEL_OPTION];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * A thread authored by Fable 5.2, Fable 5.1 or Opus 5.5 carries thinking blocks the next
 * model may be unable to read. Only the explicit per-author set resets
 * continuity; omitted, same, and future model ids never get guessed into a
 * destructive reset.
 */
export function shouldResetClaudeProviderSession(input: {
  provider: AgentProviderId;
  providerSessionModel: string | null;
  nextModel: string | null;
}): boolean {
  return (
    input.provider === "claude" &&
    input.providerSessionModel !== null &&
    input.nextModel !== null &&
    MODELS_THAT_CANNOT_READ_THREAD[input.providerSessionModel]?.has(input.nextModel) === true
  );
}
