/**
 * Placeholder emails: the owner a setup link creates has no address yet, so it gets
 * `owner@<instance-id>.invalid`. `.invalid` is a reserved TLD (RFC 2606) that never resolves,
 * so the address is unique per Studio, can never belong to anyone, and no mail can reach it.
 * Every mail sender skips such an address, and the user payload flags it (`email_placeholder`)
 * so the app hides it and offers to set a real email and password.
 */

const PLACEHOLDER_EMAIL_SUFFIX = ".invalid";

/** The first owner's address when the setup link alone created the account. */
export function placeholderOwnerEmail(instanceId: string): string {
  return `owner@${instanceId.toLowerCase()}${PLACEHOLDER_EMAIL_SUFFIX}`;
}

/** True for any address on the reserved `.invalid` TLD: nothing can ever be delivered there. */
export function isPlaceholderEmail(email: unknown): boolean {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  return at > 0 && normalized.slice(at + 1).endsWith(PLACEHOLDER_EMAIL_SUFFIX);
}
