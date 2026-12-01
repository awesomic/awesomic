import {
  createStreamingSecretRedactor,
  redactKnownSecretForms,
  redactKnownSecretsDeep,
} from "./redact-known-secret-forms.ts";

/**
 * One mask per agent turn over every secret value that turn's runtime carries
 * (the GitHub token, readable keychain values, sealed keychain values). It is
 * built once and applied where turn output is written: the loop's persisted
 * events and live deltas, the turn's error, and Sentry. Best-effort: exact
 * values and their common encodings only.
 */

/** Label for a keychain value. Starts with `[REDACTED` so the UI tool preview leaves it alone. */
export const REDACTED_KEYCHAIN_VALUE = "[REDACTED KEYCHAIN KEY]";

export interface TurnSecret {
  value: string;
  /** What the value reads as once masked. */
  replacement: string;
}

export interface TurnSecretMask {
  mask(text: string): string;
  /** Every string in a JSON-shaped value, keys included. */
  maskDeep<T>(value: T): T;
  /** Masks an error's message and stack, down its cause chain, in place, so its class survives. */
  maskError<T>(error: T): T;
  /** A fresh redactor for text that arrives in pieces; holds back a split secret until it is whole. */
  stream(): { push(chunk: string): string };
}

const MAX_CAUSE_DEPTH = 5;

export function createTurnSecretMask(secrets: readonly TurnSecret[]): TurnSecretMask {
  const groups = new Map<string, string[]>();
  for (const { value, replacement } of secrets) {
    if (!value) continue;
    groups.set(replacement, [...(groups.get(replacement) ?? []), value]);
  }
  const entries = [...groups.entries()];
  const mask = (text: string) =>
    entries.reduce((current, [replacement, values]) => redactKnownSecretForms(current, values, replacement), text);

  return {
    mask,
    maskDeep<T>(value: T): T {
      return entries.reduce<unknown>(
        (current, [replacement, values]) => redactKnownSecretsDeep(current, values, replacement),
        value,
      ) as T;
    },
    maskError<T>(error: T): T {
      let current: unknown = error;
      for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
        const masked = mask(current.message);
        if (masked !== current.message) current.message = masked;
        if (typeof current.stack === "string") current.stack = mask(current.stack);
        current = current.cause;
      }
      return error;
    },
    stream() {
      // Chained per label: each stage emits text free of its own secrets and their split-off prefixes.
      const stages = entries.map(([replacement, values]) => createStreamingSecretRedactor(values, replacement));
      return { push: (chunk: string) => stages.reduce((text, stage) => stage.push(text), chunk) };
    },
  };
}

/**
 * Masks of the turns running in this process right now. Sentry events carry no
 * turn identity, so its scrub applies every active mask.
 */
const activeMasks = new Set<TurnSecretMask>();

/** Make a turn's mask apply to process-wide sinks until the returned release runs. */
export function registerActiveTurnSecretMask(mask: TurnSecretMask): () => void {
  activeMasks.add(mask);
  return () => {
    activeMasks.delete(mask);
  };
}

export function maskWithActiveTurnSecrets(text: string): string {
  let masked = text;
  for (const mask of activeMasks) masked = mask.mask(masked);
  return masked;
}

export function maskDeepWithActiveTurnSecrets<T>(value: T): T {
  let masked = value;
  for (const mask of activeMasks) masked = mask.maskDeep(masked);
  return masked;
}
