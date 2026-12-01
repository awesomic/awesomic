/**
 * Child-process env and diagnostics redaction for `custom_proxy` turns, shared by
 * every Claude/Codex lane (sandbox CLI, host, thin). The token only ever rides
 * in the child env — never in argv or a written file.
 */
import {
  CUSTOM_PROXY_CLAUDE_TOKEN_ENV,
  CUSTOM_PROXY_CODEX_TOKEN_ENV,
} from "@/integrations/provider-subscription-contract.ts";
import { redactKnownSecretForms } from "@/shared/redact-known-secret-forms.ts";
import type { ProviderAuthInput } from "./provider.ts";
import { appendSandboxCliDiagnostic } from "./sandbox-cli-diagnostics.ts";

export type CustomProxyAuth = Extract<ProviderAuthInput, { source: "custom_proxy" }>;

export const CUSTOM_PROXY_REDACTION_REPLACEMENT = "[REDACTED]";

/** Narrow a provider auth input to the proxy member, or null for every other source. */
export function customProxyAuth(auth: ProviderAuthInput | undefined): CustomProxyAuth | null {
  return auth?.source === "custom_proxy" ? auth : null;
}

/** Claude Code appends `/v1/messages` itself, so the base URL is the proxy root unchanged. */
export function customProxyClaudeEnv(auth: CustomProxyAuth): Record<string, string> {
  return { ANTHROPIC_BASE_URL: auth.baseUrl, [CUSTOM_PROXY_CLAUDE_TOKEN_ENV]: auth.token };
}

/** Codex reads the base URL from the `model_providers.custom_proxy` CLI config, only the token is env. */
export function customProxyCodexEnv(auth: CustomProxyAuth): Record<string, string> {
  return { [CUSTOM_PROXY_CODEX_TOKEN_ENV]: auth.token };
}

/** Proxy turns keep diagnostics logging, but never the token in any recoverable form. */
export function redactCustomProxyDiagnostics(text: string, auth: CustomProxyAuth): string {
  return redactKnownSecretForms(text, auth.redactionValues, CUSTOM_PROXY_REDACTION_REPLACEMENT);
}

/**
 * The single diagnostics seam for a lane: identical to `appendSandboxCliDiagnostic`
 * for non-proxy turns. For a proxy turn the exact-token pass runs over the raw
 * join of the accumulator and the incoming chunk, before any formatting.
 *
 * Redacting each chunk on its own does not work. Chunk boundaries fall at
 * arbitrary bytes, so a token can arrive as `abc` then `xyz`; neither half
 * matches, and the formatter's newline between chunks turns the accumulator into
 * `abc\nxyz`, which never matches either. The token stays recoverable by
 * deleting one character. Joining raw first keeps the value contiguous for the
 * one pass that can see it, so a proxy turn's chunks are concatenated rather
 * than newline-separated. Every sink that reads the accumulator — durable
 * `onCliDiagnostic` entry, thrown error, stream-error attachment, host loggers —
 * therefore never sees the token.
 */
export function appendCliDiagnosticForAuth(
  current: string,
  chunk: string,
  auth: ProviderAuthInput | undefined,
): string {
  const proxyAuth = customProxyAuth(auth);
  if (!proxyAuth) return appendSandboxCliDiagnostic(current, chunk);
  return appendSandboxCliDiagnostic("", redactCustomProxyDiagnostics(current + chunk, proxyAuth));
}
