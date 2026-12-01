/**
 * The link the agent's `suggest_custom_app` tool hands a person:
 * `/apps?add_url=<server>&add_name=<name>&return_to=/tasks/<chat>`. It only
 * prefills the Add-app form; anyone can craft it, so nothing here lends it
 * authority — the form names the host, keeps every field editable, and the
 * person's own Connect click is what adds the app.
 */
import { APPS_RETURN_PATH, safeReturnPath } from "./apps-connect";

/** Mirrors the server's `display_name` cap for a custom app. */
export const CUSTOM_APP_NAME_MAX = 80;

/** The sign-in start route refuses a longer `return_to`, so a longer one falls back to Apps here. */
export const CUSTOM_APP_RETURN_TO_MAX = 512;

/** The only query keys the link is read from, and the ones closing the sheet removes. */
const CUSTOM_APP_LINK_PARAMS = ["add_url", "add_name", "return_to"] as const;

export interface CustomAppLink {
  /** Prefilled, editable name; empty when the link carries none. */
  name: string;
  /** The server address exactly as the link spelled it; the form's own validation still gates Connect. */
  serverUrl: string;
  /** `URL.hostname` of the server (punycode as-is): what the notice tells the person to check. */
  host: string;
  /** Where the sign-in chain returns, same-origin only; `/apps` for anything else. */
  returnTo: string;
}

export function readCustomAppLink(params: URLSearchParams): CustomAppLink | null {
  const rawUrl = params.get("add_url")?.trim() ?? "";
  if (!rawUrl) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname) return null;
  return {
    name: (params.get("add_name") ?? "").trim().slice(0, CUSTOM_APP_NAME_MAX),
    serverUrl: rawUrl,
    host: url.hostname,
    returnTo: returnPathOf(params.get("return_to")),
  };
}

/** The same params without the link's three keys; every other key stays as it was. */
export function stripCustomAppLink(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of CUSTOM_APP_LINK_PARAMS) next.delete(key);
  return next;
}

function returnPathOf(raw: string | null): string {
  if (raw && raw.length > CUSTOM_APP_RETURN_TO_MAX) return APPS_RETURN_PATH;
  return safeReturnPath(raw);
}
