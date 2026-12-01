import { instanceDefaults } from "@/shared/instance-defaults.ts";

/**
 * `AWESOMIC_URL` when set, else this edition's default (`instance-defaults.ts`: `null` on
 * Awesomic itself, the Awesomic origin in the open-source edition). `null` turns the whole
 * Awesomic connection off: no Connect step, no heartbeat. A set value must be an HTTP(S) origin.
 */
export function resolveAwesomicUrl(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return instanceDefaults.awesomicUrl;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("AWESOMIC_URL must be an absolute HTTP(S) origin");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("AWESOMIC_URL must be an absolute HTTP(S) origin");
  return url.origin;
}
