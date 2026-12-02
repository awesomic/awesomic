/**
 * The owner a self-hosted setup link creates has no email yet: the server gives it a
 * placeholder on the reserved `.invalid` TLD (`owner@<instance-id>.invalid`, mirrored from
 * `worker-engine/src/auth/placeholder-email.ts`). That address is a storage detail, never
 * something to show, so every render site of a user email goes through `displayEmail`.
 */

const PLACEHOLDER_EMAIL_SUFFIX = ".invalid";

/** True for an address on the reserved `.invalid` TLD — no mail can ever reach it. */
export function isPlaceholderEmail(email: string | null | undefined): boolean {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  return at > 0 && normalized.slice(at + 1).endsWith(PLACEHOLDER_EMAIL_SUFFIX);
}

/**
 * The email to show, or `null` when there is none worth showing: empty, a placeholder, or an
 * account the server flags as `emailPlaceholder`. Callers fall back to the name (`name || displayEmail(email)`).
 */
export function displayEmail(email: string | null | undefined, emailPlaceholder?: boolean | null): string | null {
  if (emailPlaceholder === true) return null;
  const trimmed = typeof email === "string" ? email.trim() : "";
  if (!trimmed || isPlaceholderEmail(trimmed)) return null;
  return trimmed;
}

/** A person's label: their name, else a real email, else `fallback`. */
export function personLabel(
  person: {
    name?: string | null | undefined;
    email?: string | null | undefined;
    emailPlaceholder?: boolean | null | undefined;
  },
  fallback = "Owner",
): string {
  return person.name?.trim() || displayEmail(person.email, person.emailPlaceholder) || fallback;
}

/** "Signed in as …": the real email when there is one, else the person's name. */
export function accountLabel(person: {
  name?: string | null | undefined;
  email?: string | null | undefined;
  emailPlaceholder?: boolean | null | undefined;
}): string {
  return displayEmail(person.email, person.emailPlaceholder) ?? personLabel(person);
}
