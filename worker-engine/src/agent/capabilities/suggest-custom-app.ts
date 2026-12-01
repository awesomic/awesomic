import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";

/**
 * The agent cannot add a custom MCP app; it hands the person a Studio link
 * that opens the Add-app form prefilled, and the person's own Connect click
 * (rate limit, scope check, probe, under their session) is the control.
 *
 * Everything here is static: no DNS, no network, no database. The link is a
 * convenience, not an authority — the form names the host and shows the full
 * URL so the person checks the address before adding anything.
 */

/** The custom app `display_name` cap: the create/update route enforces this same constant. */
export const CUSTOM_APP_NAME_MAX = 80;
/** Longest server URL the tool accepts; the form's own validation re-checks it. */
export const CUSTOM_APP_URL_MAX = 2048;

export interface SuggestCustomAppInput {
  /** Studio's public origin (`PUBLIC_APP_URL`), the only base the link is built on. */
  publicAppUrl: string;
  /** The originating chat; the sign-in chain returns to `/tasks/<taskId>`. */
  taskId: string;
  name: string;
  url: string;
}

export type SuggestCustomAppResult = { ok: true; link: string } | { ok: false; message: string };

/**
 * One plain sentence per egress refusal, so the model can tell the user what
 * to fix. Any reason not named here is still refused, with the generic line.
 */
const URL_REFUSALS: Readonly<Record<string, string>> = {
  invalid_url: "The server URL is not a valid URL.",
  https_required: "The server URL must start with https://.",
  credentials_not_allowed: "The server URL must not contain a username or password.",
  invalid_hostname: "The server URL has no usable host name.",
  localhost_blocked: "The server URL points at localhost; a custom app needs a public address.",
  private_ip_blocked: "The server URL points at a private or internal address; a custom app needs a public address.",
};

/** The studio path the link opens: `/apps` redirects to Explore's Apps tab with the query kept. */
export const CUSTOM_APP_LINK_PATH = "/apps";

export function suggestCustomApp(input: SuggestCustomAppInput): SuggestCustomAppResult {
  const name = input.name.trim();
  if (name.length === 0) return { ok: false, message: "The app needs a name." };
  if (name.length > CUSTOM_APP_NAME_MAX) {
    return { ok: false, message: `The app name must be ${CUSTOM_APP_NAME_MAX} characters or fewer.` };
  }
  const url = input.url.trim();
  if (url.length === 0 || url.length > CUSTOM_APP_URL_MAX) {
    return { ok: false, message: URL_REFUSALS.invalid_url ?? "The server URL is not a valid URL." };
  }
  const verdict = validateRemoteMcpUrl(url);
  if (!verdict.ok) {
    return {
      ok: false,
      message: (verdict.reason && URL_REFUSALS[verdict.reason]) || "The server URL is not allowed.",
    };
  }
  const params = new URLSearchParams();
  params.set("add_url", url);
  params.set("add_name", name);
  params.set("return_to", `/tasks/${input.taskId}`);
  const base = input.publicAppUrl.replace(/\/+$/, "");
  return { ok: true, link: `${base}${CUSTOM_APP_LINK_PATH}?${params.toString()}` };
}

/** What the model reads back: the link and how the person finishes from there. */
export function suggestCustomAppToolResult(link: string): string {
  return [
    `Send this link to the user so they can add the app: ${link}`,
    "It opens Studio's Add-app form with the name and server address filled in.",
    "They check the address and click Connect; if the app asks them to sign in, they click Sign in and come back to this chat.",
    "The app is usable from their next message.",
    "You cannot add it yourself. Never ask for or pass API keys in chat: if the app needs a key, the user types it in the form.",
  ].join(" ");
}
