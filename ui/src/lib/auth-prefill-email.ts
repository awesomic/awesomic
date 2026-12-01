/** The query key an auth page reads a prefilled email from (`/signup?email=…`, `/login?email=…`). */
const EMAIL_PARAM = "email";

/** The email an auth page opens filled in: only something that looks like an address, never trusted further. */
export function readPrefilledEmail(params: URLSearchParams): string | null {
  const value = params.get(EMAIL_PARAM)?.trim();
  return value && value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value) ? value : null;
}

/** `params` with the email set, for the page that sends someone to sign in or sign up as that address. */
export function withPrefilledEmail(params: URLSearchParams, email: string): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set(EMAIL_PARAM, email);
  return next;
}
