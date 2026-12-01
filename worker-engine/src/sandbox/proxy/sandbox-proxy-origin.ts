export interface SandboxProxyOrigin {
  /** Normalized HTTP(S) origin with no trailing slash. */
  origin: string;
  /** Host (including a non-default port) accepted by the sandbox network policy. */
  host: string;
}

export class InvalidSandboxProxyOriginError extends Error {
  constructor() {
    super("Invalid sandbox proxy public origin");
    this.name = "InvalidSandboxProxyOriginError";
  }
}

/**
 * Parse the public sandbox broker boundary once for both URL construction and
 * network-policy derivation. Only an HTTP(S) origin is valid: accepting path,
 * credentials, query, or fragment would make broker URL concatenation ambiguous
 * and could silently point the sandbox at a different route.
 */
export function normalizeSandboxProxyOrigin(raw: string | null | undefined): SandboxProxyOrigin {
  const value = raw?.trim();
  if (!value) throw new InvalidSandboxProxyOriginError();

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new InvalidSandboxProxyOriginError();
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.host === "" ||
    parsed.origin === "null"
  ) {
    throw new InvalidSandboxProxyOriginError();
  }

  return {
    origin: parsed.origin,
    host: parsed.host,
  };
}
