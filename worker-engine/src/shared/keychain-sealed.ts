import { isIP } from "node:net";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

/**
 * Policy for sealed keychain entries: the sandbox firewall adds the value to
 * requests for one host in one header, and the agent never sees it. The host
 * must be one exact public API hostname the runtime itself does not talk to;
 * the header must be one a key can travel in.
 */

/** The preset header: its value is sent as `Bearer <value>`. Any other header carries the value raw. */
export const SEALED_AUTHORIZATION_HEADER = "authorization";

const HOSTNAME_MAX_LENGTH = 253;
const HEADER_NAME_MAX_LENGTH = 64;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** Two or more labels and an alphabetic top-level label, so IPv4 literals and bare names fail. */
const HOSTNAME_RE = new RegExp(`^(?:${HOST_LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);
/** RFC 7230 `token`, already lowercased. */
const HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

/** Private-network names that never resolve to a public API. */
const PRIVATE_HOST_SUFFIXES = ["localhost", "local", "internal", "lan", "arpa"] as const;

/**
 * Hosts the runtime itself reaches, so a firewall rule there would rewrite the
 * runtime's own requests: this operator's own domains and the Awesomic it connects
 * to (`instance-defaults.ts`), engine control planes reached directly, and
 * GitHub, where the turn's git credential is sent. The deployment's own URLs
 * are added from the environment by the caller.
 *
 * `api.anthropic.com` and `api.openai.com` are always listed: some engine lanes
 * (e.g. thin Claude subscription) call these hosts directly from the shared
 * project VM, so a VM-wide firewall rule would hijack collaborators' turns.
 */
const RUNTIME_HOST_SUFFIXES = [
  ...instanceDefaults.blockedCustomHosts,
  ...awesomicHost(instanceDefaults.awesomicUrl),
  "api.anthropic.com",
  "api.openai.com",
  "cursor.sh",
  "chatgpt.com",
  "claude.ai",
  "github.com",
  "githubusercontent.com",
];

/** The host of the Awesomic this instance connects to; none when this is Awesomic itself. */
function awesomicHost(url: string | null): string[] {
  if (!url) return [];
  try {
    return [new URL(url).hostname.toLowerCase()];
  } catch {
    return [];
  }
}

/** Environment URLs naming the hosts this deployment's runtime, broker and engine providers are served from. */
const RUNTIME_URL_ENV_NAMES = [
  "PUBLIC_APP_URL",
  "UI_BASE_URL",
  "WORKER_BASE_URL",
  "SANDBOX_PROXY_PUBLIC_BASE_URL",
  "RUNTIME_CONTROL_PLANE_URL",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "OPENROUTER_BASE_URL",
] as const;

/** Headers that frame or route the request, or carry another credential: never a key slot. */
const DENIED_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "te",
  "upgrade",
  "keep-alive",
  "trailer",
  "cookie",
  "set-cookie",
]);
const DENIED_HEADER_PREFIXES = ["proxy-"] as const;

export type SealedHostResult = { ok: true; host: string } | { ok: false };
export type SealedHeaderResult = { ok: true; header: string } | { ok: false };

function matchesHostSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** Hostnames of the runtime URLs configured in `env`; unparseable values are skipped. */
export function runtimeOwnedHostsFromEnv(env: Record<string, string | undefined>): string[] {
  const hosts: string[] = [];
  for (const name of RUNTIME_URL_ENV_NAMES) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    try {
      hosts.push(new URL(raw).hostname.toLowerCase());
    } catch {
      // Not a URL: it names no host to protect.
    }
  }
  return hosts;
}

/** A bare public hostname such as `api.stripe.com`: no scheme, port, path, wildcard or IP. */
export function validateSealedHost(raw: unknown, runtimeHosts: readonly string[] = []): SealedHostResult {
  if (typeof raw !== "string") return { ok: false };
  const host = raw.trim().toLowerCase();
  if (!host || host.length > HOSTNAME_MAX_LENGTH || isIP(host) !== 0 || !HOSTNAME_RE.test(host)) return { ok: false };
  const denied = [...PRIVATE_HOST_SUFFIXES, ...RUNTIME_HOST_SUFFIXES, ...runtimeHosts];
  if (denied.some((suffix) => matchesHostSuffix(host, suffix))) return { ok: false };
  return { ok: true, host };
}

/** The header name a sealed key is sent in, lowercased; `authorization` is the Bearer preset. */
export function validateSealedHeader(raw: unknown): SealedHeaderResult {
  if (typeof raw !== "string") return { ok: false };
  const header = raw.trim().toLowerCase();
  if (!header || header.length > HEADER_NAME_MAX_LENGTH || !HEADER_TOKEN_RE.test(header)) return { ok: false };
  if (DENIED_HEADERS.has(header) || DENIED_HEADER_PREFIXES.some((prefix) => header.startsWith(prefix))) {
    return { ok: false };
  }
  return { ok: true, header };
}

/** A sealed value travels in an HTTP header, so it may not contain control characters. */
export function isHeaderSafeValue(value: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this rejects
  return !/[\u0000-\u001f\u007f]/.test(value);
}
