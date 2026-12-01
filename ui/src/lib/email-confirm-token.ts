const EMAIL_CONFIRM_PATH = "/confirm-email";
const TOKEN_PARAM = "token";

let stashedToken: string | null = null;

interface BootLocation {
  pathname: string;
  search: string;
  hash: string;
}

interface BootHistory {
  state: unknown;
  replaceState: (data: unknown, unused: string, url?: string) => void;
}

/** Moves the mailbox bearer out of the address before telemetry or React starts. */
export function stashEmailConfirmationTokenFromLocation(location: BootLocation, history: BootHistory): void {
  if (location.pathname !== EMAIL_CONFIRM_PATH) return;
  // The emailed link carries the bearer in the fragment, which no request sends to a server.
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  if (!params.has(TOKEN_PARAM)) return;
  const candidate = params.get(TOKEN_PARAM);
  stashedToken = candidate || null;
  params.delete(TOKEN_PARAM);
  const hash = params.toString();
  history.replaceState(history.state, "", `${EMAIL_CONFIRM_PATH}${location.search}${hash ? `#${hash}` : ""}`);
}

/** React may render twice, so the page peeks rather than consuming the boot-time token. */
export function peekEmailConfirmationToken(): string | null {
  return stashedToken;
}

export function clearEmailConfirmationToken(): void {
  stashedToken = null;
}

/** Defence in depth for URL-bearing telemetry that bypasses the boot rewrite. */
export function scrubEmailConfirmationToken(value: string): string {
  return value.replace(/([?&#]token=)[^&#\s"'<>]*/g, "$1[redacted]");
}
