import type { ProviderSubscriptionProvider } from "@/integrations/provider-subscription-contract.ts";

/**
 * Direct-subscription destinations characterized on 2026-07-26.
 *
 * Claude: Anthropic's corporate-proxy documentation names these three
 * required destinations. Codex: pinned CLI 0.153.4 contains the ChatGPT
 * inference route, account refresh route, and API reachability endpoint.
 */
export const PROVIDER_DIRECT_EGRESS_DOMAINS = {
  claude: ["api.anthropic.com", "statsig.anthropic.com", "sentry.io"],
  codex: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
} as const satisfies Readonly<Record<ProviderSubscriptionProvider, readonly string[]>>;
