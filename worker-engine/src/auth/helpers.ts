/**
 * Auth helper utilities.
 * Password hashing, token generation, email validation.
 */

/**
 * Production bcrypt work factor (~250 ms per hash on M1). The
 * security-audit P3 invariant locks this in stone.
 */
const PRODUCTION_BCRYPT_COST = 12;

/**
 * Pre-computed bcrypt hash used to equalize failed-login timing.
 *
 * The login path verifies this hash whenever there is no stored hash to check —
 * no such account, or an OAuth-only account whose `password_hash` is NULL — so a
 * failed attempt costs the same wall-clock time as verifying a real password.
 * That parity only holds while this hash's cost equals the cost real passwords
 * are hashed at: a cheaper hash here would let response timing distinguish
 * OAuth-only / absent accounts from password accounts. Its embedded cost MUST
 * equal {@link PRODUCTION_BCRYPT_COST}; `helpers.test.ts` locks that and fails
 * if it drifts. Regenerate on a cost change with:
 *   Bun.password.hash("dummy", { algorithm: "bcrypt", cost: PRODUCTION_BCRYPT_COST })
 */
export const PASSWORD_TIMING_EQUALIZER_HASH = "$2b$12$Isd8Vnak5Rn5MrXbiTee/OXOVbfYl4IPhFLFL4z3IBQ8dy6Tho69m";

/**
 * Resolve the effective bcrypt cost given an environment.
 *
 * Gated on `NODE_ENV === "test"` so production deploys (where `NODE_ENV` is
 * `"production"` or unset) always get cost 12, regardless of any
 * `BCRYPT_COST_TEST_OVERRIDE` value that might leak in. Bun auto-sets
 * `NODE_ENV=test` for `bun test`, so the test-runner override path triggers
 * automatically there. Pure function (env passed in) so the resolution
 * matrix can be tested without monkey-patching the module load order.
 */
export function resolveBcryptCost(env: NodeJS.ProcessEnv): number {
  if (env.NODE_ENV !== "test") return PRODUCTION_BCRYPT_COST;
  const raw = env.BCRYPT_COST_TEST_OVERRIDE;
  if (raw === undefined || raw === "") return PRODUCTION_BCRYPT_COST;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 4 || parsed > 14) {
    throw new Error(
      `BCRYPT_COST_TEST_OVERRIDE=${raw} out of range (expected integer in [4, 14]); refusing silent fallback.`,
    );
  }
  return parsed;
}

const DEFAULT_BCRYPT_COST = resolveBcryptCost(process.env);

/**
 * Hash a password using Bun's built-in bcrypt.
 *
 * @param cost optional override — production callers should NOT pass this and
 * rely on the suite-wide default. Used by security-audit tests to assert the
 * production cost regardless of any test-env speed override.
 */
export async function hashPassword(password: string, cost: number = DEFAULT_BCRYPT_COST): Promise<string> {
  return Bun.password.hash(password, { algorithm: "bcrypt", cost });
}

/**
 * Verify a password against a bcrypt hash.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

/**
 * Generate a cryptographically strong random 32-byte hex token.
 */
export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Validate email format.
 */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Extract the domain part from an email address.
 */
export function extractDomain(email: string): string {
  return email.split("@")[1]?.toLowerCase() ?? "";
}

/** Max phone length. Mirrors `PHONE_MAX` in `ui/src/lib/validation/auth.ts`. */
export const SIGNUP_PHONE_MAX = 32;
/**
 * Lenient phone charset — digits, whitespace, and `+ - ( )`. Mirrors
 * `PHONE_PATTERN` in `ui/src/lib/validation/auth.ts`. The field is capture-only
 * (no SMS verification), so we do NOT enforce an international format; we only
 * reject input the client's own rules would never allow.
 */
const SIGNUP_PHONE_PATTERN = /^[\d\s()+-]+$/;

/** Result of parsing the optional sign-up phone at the register boundary. */
export type ParsedSignupPhone = { ok: true; phone: string | null } | { ok: false };

/**
 * Parse the optional capture-only phone number from an untrusted register body,
 * enforcing the same lenient contract the client uses
 * (`ui/src/lib/validation/auth.ts`): optional; trimmed; at most
 * {@link SIGNUP_PHONE_MAX} characters; digits/space/`+`/`-`/`(`/`)` only.
 *
 * An absent key, an explicit `null`, or an empty/whitespace-only string means
 * "not provided" and yields `{ ok: true, phone: null }`. A present value of any
 * other non-string type — or a provided string that is too long or has a bad
 * charset — yields `{ ok: false }` so the caller can reject the request with its
 * standard validation error: the legitimate client either omits the field or
 * sends a string, so a number/object/array is malformed input we refuse rather
 * than silently drop. Parsed once, at the boundary.
 */
export function parseSignupPhone(raw: unknown): ParsedSignupPhone {
  if (raw === undefined || raw === null) return { ok: true, phone: null };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, phone: null };
  if (trimmed.length > SIGNUP_PHONE_MAX) return { ok: false };
  if (!SIGNUP_PHONE_PATTERN.test(trimmed)) return { ok: false };
  return { ok: true, phone: trimmed };
}
