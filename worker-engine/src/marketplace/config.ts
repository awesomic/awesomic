import { createLogger } from "@/shared/logger.ts";

const log = createLogger("marketplace-config");
const MARKETPLACE_CONFIG_KEYS = [
  "MARKETPLACE_API_BASE_URL",
  "MARKETPLACE_CLIENT_ID",
  "MARKETPLACE_CLIENT_SECRET",
  "MARKETPLACE_WEBHOOK_SECRET",
  "MARKETPLACE_WEB_BASE_URL",
] as const;

export interface MarketplaceConfig {
  apiBaseUrl: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  webBaseUrl: string;
}

function validUrl(raw: string, production: boolean): boolean {
  try {
    const url = new URL(raw);
    return production ? url.protocol === "https:" : url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function loadMarketplaceConfig(
  env: Record<string, string | undefined> = process.env,
  production = env.NODE_ENV === "production",
): MarketplaceConfig | null {
  const values = MARKETPLACE_CONFIG_KEYS.map((key) => env[key]?.trim() ?? "");
  if (values.every((value) => value === "")) return null;
  if (values.some((value) => value === "")) {
    log.warn("Marketplace integration is disabled because its configuration bundle is incomplete");
    return null;
  }
  const [apiBaseUrl, clientId, clientSecret, webhookSecret, webBaseUrl] = values as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (
    !validUrl(apiBaseUrl, production) ||
    !validUrl(webBaseUrl, production) ||
    clientSecret.length < 32 ||
    webhookSecret.length < 32 ||
    clientSecret === webhookSecret
  ) {
    log.warn("Marketplace integration is disabled because its configuration bundle is invalid");
    return null;
  }
  return {
    apiBaseUrl: apiBaseUrl.replace(/\/$/, ""),
    clientId,
    clientSecret,
    webhookSecret,
    webBaseUrl: webBaseUrl.replace(/\/$/, ""),
  };
}

/**
 * A task's page in the customer's Awesomic web app (the board's "previous workspace" link). Mirrors the
 * Marketplace's own `talent_panel.links.task` (route `v2.task.show`), so the board needs no per-task detail read.
 */
export function clientAppTaskUrl(config: Pick<MarketplaceConfig, "webBaseUrl">, hash: string): string {
  return `${config.webBaseUrl}/task/${encodeURIComponent(hash)}?from=studio`;
}

/**
 * The Awesomic web app's plans page, where billing shared with a talent plan (mixed billing) is managed.
 * `from=studio` tells the web app not to redirect this visit back to Studio, which would loop.
 */
export function awesomicPlansUrl(config: Pick<MarketplaceConfig, "webBaseUrl">): string {
  return `${config.webBaseUrl}/plans?from=studio`;
}

/**
 * The Awesomic web app's sign-out. Studio sends a Marketplace-linked customer here after its own sign-out:
 * that browser session is what signs them straight back in from the website's "Log In". When Studio has a
 * trusted login URL, the web app returns there after clearing its own session.
 */
export function marketplaceSignOutUrl(
  config: Pick<MarketplaceConfig, "webBaseUrl">,
  studioLoginUrl: string | null,
): string {
  const logoutUrl = new URL(`${config.webBaseUrl}/logout`);
  if (studioLoginUrl) logoutUrl.searchParams.set("return_to", studioLoginUrl);
  return logoutUrl.href;
}
