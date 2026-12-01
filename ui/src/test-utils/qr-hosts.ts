import { LOCAL_QR_HOST, STUDIO_ORIGIN, SUPER_ORIGIN } from "../lib/qr-login-code";

/**
 * The two environments QR sign-in tests move between: the instance's release hosts (Studio and
 * Super in Production), or stand-in hosts where the instance has none.
 */
export const STUDIO = STUDIO_ORIGIN ?? "https://studio.example.test";
export const SUPER = SUPER_ORIGIN ?? "https://super.example.test";
/** The instance's local dev stack on a given port: the one plain-http QR origin. */
export function localOrigin(port: number): string {
  return `http://${LOCAL_QR_HOST}:${port}`;
}

/** `https://host` → `host`. */
export function hostOf(origin: string): string {
  return new URL(origin).host;
}
