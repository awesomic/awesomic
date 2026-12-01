function formatUuid(bytes: Uint8Array): string {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function randomValuesUuid(): string | null {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    return null;
  }

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return formatUuid(bytes);
}

/**
 * Generate a UUID. Prefers `crypto.randomUUID()`, then cryptographic
 * `getRandomValues()` for local HTTP dev domains.
 *
 * Falls back to a `Math.random`-based v4 string only for UI-only identifiers
 * where collisions are cosmetic (toast IDs, activity entries).
 */
export const uuid = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  const secureFallback = randomValuesUuid();
  if (secureFallback) return secureFallback;

  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
};

/**
 * UUID for security-sensitive purposes (idempotency keys, anti-replay nonces).
 * Throws if no secure randomness is available rather than falling back to
 * `Math.random` — a PRNG collision on an Idempotency-Key could return another
 * user's run.
 */
export const secureUuid = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  const secureFallback = randomValuesUuid();
  if (secureFallback) return secureFallback;

  throw new Error("Secure UUID unavailable: crypto.getRandomValues requires a modern browser.");
};
