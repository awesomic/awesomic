import { registrableDomain } from "@/browser-store/registrable-domain.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

/**
 * Hosts a person's VM browser must never reach, as Chrome
 * `--host-resolver-rules` entries (`MAP <host> ~NOTFOUND`, and the same for
 * the trailing-dot form `<host>.` a page can also use). Resolver rules cover
 * navigations, subresources, workers and WebSockets alike.
 *
 * - Every sealed keychain host of the project: the VM firewall adds the
 *   project's key to every request to that host, so any web page could spend it.
 * - Awesomic's own app, API and site origins, so nobody signs in to Awesomic
 *   inside the VM browser and lets their agent drive that session.
 *
 * Third-party AI hosts the runtime also talks to (Anthropic, OpenAI, the managed Codex proxy,
 * OpenRouter base URLs) are NOT blocked: people legitimately browse them.
 */

/** The first five runtime URL env names of `shared/keychain-sealed.ts`: Awesomic's own app/API/site origins. */
const AWESOMIC_ORIGIN_ENV_NAMES = [
  "PUBLIC_APP_URL",
  "UI_BASE_URL",
  "WORKER_BASE_URL",
  "SANDBOX_PROXY_PUBLIC_BASE_URL",
  "RUNTIME_CONTROL_PLANE_URL",
] as const;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** Two or more DNS labels with an alphabetic TLD: no IP literals, no spaces or commas that could add a rule. */
const HOSTNAME_RE = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);

function blockableHost(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  return host.length <= 253 && HOSTNAME_RE.test(host) ? host : null;
}

/**
 * This instance's own domains, blocked with every subdomain: the registrable domain of each app
 * origin host and the sites base domain (`instance-defaults.ts`).
 */
export const AWESOMIC_BLOCKED_DOMAINS: readonly string[] = [
  ...new Set(
    [...instanceDefaults.appOriginHosts.map((host) => registrableDomain(host)), instanceDefaults.sitesBaseDomain]
      .map((domain) => (domain ? blockableHost(domain) : null))
      .filter((domain): domain is string => domain !== null),
  ),
];

function hostOfUrl(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    return blockableHost(new URL(raw.trim()).hostname);
  } catch {
    return null;
  }
}

/**
 * The resolver rule list, deduplicated and sorted so two starts with the same
 * inputs compare equal. Hosts that are not plain DNS names (an IP literal,
 * `localhost`, malformed input) are dropped: a resolver rule cannot block them
 * and they must never inject another rule.
 */
export function buildBrowserResolverRules(input: {
  sealedHosts: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
}): string[] {
  const exact = new Set<string>();
  for (const raw of input.sealedHosts) {
    const host = blockableHost(raw);
    if (host) exact.add(host);
  }
  for (const name of AWESOMIC_ORIGIN_ENV_NAMES) {
    const host = hostOfUrl(input.env[name]);
    if (host) exact.add(host);
  }
  for (const domain of AWESOMIC_BLOCKED_DOMAINS) exact.add(domain);
  // A fully qualified name (`api.stripe.com.`) resolves to the same host, so each rule also has its dotted form.
  const rules = [...exact].sort().flatMap((host) => [`MAP ${host} ~NOTFOUND`, `MAP ${host}. ~NOTFOUND`]);
  for (const domain of AWESOMIC_BLOCKED_DOMAINS) rules.push(`MAP *.${domain} ~NOTFOUND`, `MAP *.${domain}. ~NOTFOUND`);
  return rules;
}

/** Whether a browser started with `running` rules already blocks every host `wanted` blocks. */
export function resolverRulesCover(running: readonly string[], wanted: readonly string[]): boolean {
  const have = new Set(running);
  return wanted.every((rule) => have.has(rule));
}
