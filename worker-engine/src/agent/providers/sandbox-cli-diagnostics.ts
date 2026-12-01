/**
 * Bounded, redacted stderr/non-JSON diagnostics for in-sandbox CLI adapters
 * (codex + opencode). Diagnostics are logged host-side on a failed sandbox
 * command — never surfaced raw to the user — so every credential shape that can
 * ride a sandbox turn is scrubbed: Bearer headers, per-sandbox `sbx_` tokens,
 * DigitalOcean `rt_` runtime tokens, and upstream `sk-` keys.
 */

export const MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS = 1_200;

export function redactSandboxCliDiagnostics(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsbx_[A-Za-z0-9._-]+/g, "[REDACTED_SBX]")
    .replace(/\brt_[A-Za-z0-9._-]+/g, "[REDACTED_RT]")
    .replace(/\bsk-[A-Za-z0-9._-]+/g, "[REDACTED_SK]");
}

export function appendSandboxCliDiagnostic(current: string, chunk: string): string {
  const redacted = redactSandboxCliDiagnostics(chunk).trim();
  if (!redacted) return current;
  const next = current ? `${current}\n${redacted}` : redacted;
  return next.length > MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS
    ? next.slice(next.length - MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS)
    : next;
}
