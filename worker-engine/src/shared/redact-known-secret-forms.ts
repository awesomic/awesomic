const MIN_KNOWN_SECRET_LENGTH = 8;

function encodedSecretForms(secret: string): string[] {
  const forms = new Set<string>([secret]);
  try {
    forms.add(Buffer.from(secret, "utf8").toString("base64"));
    forms.add(Buffer.from(secret, "utf8").toString("base64url"));
  } catch {
    // The literal form remains covered when an encoding is unavailable.
  }
  try {
    forms.add(encodeURIComponent(secret));
  } catch {
    // The literal form remains covered when URI encoding fails.
  }
  forms.add(JSON.stringify(secret).slice(1, -1));
  return [...forms].filter((form) => form.length >= MIN_KNOWN_SECRET_LENGTH);
}

/**
 * Every recoverable form of the known secrets, longest first so a shorter
 * representation cannot expose the remainder of a longer one. Exported for a
 * redaction that runs where these helpers cannot (a script on the runtime).
 */
export function knownSecretForms(knownSecrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of knownSecrets) {
    if (typeof secret !== "string" || secret.length < MIN_KNOWN_SECRET_LENGTH) continue;
    for (const form of encodedSecretForms(secret)) forms.add(form);
  }
  return [...forms].sort((left, right) => right.length - left.length);
}

/** Redact known secret values and their recoverable encoded representations. */
export function redactKnownSecretForms(input: string, knownSecrets: readonly string[], replacement: string): string {
  let redacted = input;
  for (const form of knownSecretForms(knownSecrets)) redacted = redacted.replaceAll(form, replacement);
  return redacted;
}

/**
 * `redactKnownSecretForms` over every string in a plain JSON-shaped value —
 * keys included — for provider events whose secret can sit at any depth (a
 * shell `env` dump inside a tool result). Class instances pass through
 * untouched. With nothing to hide the value is returned as is.
 */
export function redactKnownSecretsDeep(value: unknown, knownSecrets: readonly string[], replacement: string): unknown {
  if (knownSecrets.length === 0) return value;
  if (typeof value === "string") return redactKnownSecretForms(value, knownSecrets, replacement);
  if (Array.isArray(value)) return value.map((item) => redactKnownSecretsDeep(item, knownSecrets, replacement));
  if (!value || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      redactKnownSecretForms(key, knownSecrets, replacement),
      redactKnownSecretsDeep(item, knownSecrets, replacement),
    ]),
  );
}

/**
 * `redactKnownSecretForms` for text that arrives in pieces (live message
 * deltas). A secret can straddle two pieces, where neither piece alone contains
 * it, so each push holds back the longest tail that is still the start of a
 * known secret — in any of the encoded forms `redactKnownSecretForms` masks —
 * and prepends it to the next piece. What a push returns never
 * contains a secret or a split-off prefix of one. The caller drops whatever is
 * still held when the stream ends; the final, persisted text is redacted whole.
 */
export function createStreamingSecretRedactor(
  knownSecrets: readonly string[],
  replacement: string,
): { push(chunk: string): string } {
  const secrets = knownSecrets.filter(
    (secret) => typeof secret === "string" && secret.length >= MIN_KNOWN_SECRET_LENGTH,
  );
  const forms = [...new Set(secrets.flatMap(encodedSecretForms))];
  let held = "";
  return {
    push(chunk: string): string {
      if (secrets.length === 0) return chunk;
      const text = held + chunk;
      let hold = 0;
      for (const form of forms) {
        for (let length = Math.min(form.length - 1, text.length); length > hold; length--) {
          if (form.startsWith(text.slice(text.length - length))) {
            hold = length;
            break;
          }
        }
      }
      held = text.slice(text.length - hold);
      return redactKnownSecretForms(text.slice(0, text.length - hold), secrets, replacement);
    },
  };
}
