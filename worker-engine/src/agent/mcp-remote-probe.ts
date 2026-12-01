import type { lookup } from "node:dns/promises";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, ListToolsResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { $ZodError } from "zod/v4/core";
import { isRedirectResponse, pinnedHostname, pinnedRequest, resolvePinnedAddress } from "@/security/pinned-request.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("mcp-remote-probe");

const DEFAULT_MCP_PROBE_TIMEOUT_MS = 5000;

/** Why a remote MCP endpoint could not be used; each kind has one plain message. */
export type RemoteMcpProbeFailure =
  | "auth_rejected"
  | "sign_in_required"
  | "unreachable"
  | "not_mcp"
  | "blocked_address"
  | "failed";

export const REMOTE_MCP_PROBE_FAILURE_MESSAGES: Record<RemoteMcpProbeFailure, string> = {
  auth_rejected: "The server rejected this API key. Check the key and try again.",
  sign_in_required:
    "This app asks you to sign in with its own account, which Studio can't do yet. If it also accepts an API key, add one.",
  unreachable: "Couldn't reach this server. Check the URL.",
  not_mcp: "This URL didn't respond like an MCP server.",
  blocked_address: "This URL points to a private network address, which apps can't use.",
  failed: "Couldn't connect to this server. Try again in a moment.",
};

/** Carries only the classified kind; its message never echoes transport text. */
export class RemoteMcpProbeError extends Error {
  constructor(
    readonly failure: RemoteMcpProbeFailure,
    /** On `sign_in_required`: the protected-resource metadata URL the server's 401 named (RFC 9728). */
    readonly resourceMetadataUrl: string | null = null,
  ) {
    super(REMOTE_MCP_PROBE_FAILURE_MESSAGES[failure]);
    this.name = "RemoteMcpProbeError";
  }
}

/**
 * Map a probe/transport failure to its kind. HTTP status decides auth vs server
 * trouble; a response that is not an MCP protocol answer is `not_mcp`; anything
 * that never produced a response (DNS, refused, TLS, timeout) is `unreachable`.
 */
export function classifyRemoteMcpProbeFailure(err: unknown): RemoteMcpProbeFailure {
  if (err instanceof RemoteMcpProbeError) return err.failure;
  if (err instanceof StreamableHTTPError) {
    // `code` is the HTTP status, or -1 for a non-MCP content type.
    const status = err.code ?? -1;
    if (status === 401 || status === 403) return "auth_rejected";
    // A timeout or rate limit is the server being busy, not the wrong URL.
    if (status === 408 || status === 429 || status >= 500) return "failed";
    return "not_mcp";
  }
  if (err instanceof McpError) {
    // A JSON-RPC error is a real MCP server answering; only a dropped or
    // timed-out connection means it was never reached.
    return err.code === ErrorCode.RequestTimeout || err.code === ErrorCode.ConnectionClosed ? "unreachable" : "failed";
  }
  if (err instanceof SyntaxError || err instanceof $ZodError) return "not_mcp";
  return "unreachable";
}

export interface RemoteMcpProbeResult {
  toolNames: string[];
  tools?: Array<{ name: string; description?: string }>;
  protocolVersion?: string;
}

export interface RemoteMcpProbeNetworkDeps {
  lookup?: typeof lookup;
  fetch?: FetchLike;
}

/**
 * Resolve once, reject mixed public/private answers, and force every MCP
 * transport request onto that validated socket address. The original hostname
 * remains the HTTP Host and TLS identity, while redirects fail closed.
 */
export async function createPinnedRemoteMcpFetch(
  endpointUrl: string,
  signal: AbortSignal,
  deps: RemoteMcpProbeNetworkDeps = {},
): Promise<FetchLike> {
  const endpoint = new URL(endpointUrl);
  const hostname = pinnedHostname(endpoint);
  let resolution: Awaited<ReturnType<typeof resolvePinnedAddress>>;
  try {
    resolution = await resolvePinnedAddress(hostname, { ...(deps.lookup ? { lookup: deps.lookup } : {}), signal });
  } catch (error) {
    if (signal.aborted) throw new Error("Remote MCP probe timed out");
    throw error;
  }
  signal.throwIfAborted();
  // No answer at all is a name that does not resolve, not a private address.
  if (resolution.kind === "no_answer") throw new RemoteMcpProbeError("unreachable");
  if (resolution.kind === "reserved") throw new RemoteMcpProbeError("blocked_address");
  const { pinned } = resolution;

  const fetchImpl = deps.fetch ?? globalThis.fetch;
  return async (input, init) => {
    const requestUrl = new URL(input);
    if (requestUrl.origin !== endpoint.origin) throw new Error("Remote MCP cross-origin request blocked");
    const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    let request: ReturnType<typeof pinnedRequest>;
    try {
      request = pinnedRequest(requestUrl, pinned, init, requestSignal);
    } catch {
      throw new Error("Remote MCP pinned address was invalid");
    }
    const response = await fetchImpl(request.url, request.init);
    // An MCP endpoint answers in place; a redirect is not an MCP response.
    if (isRedirectResponse(response)) throw new RemoteMcpProbeError("not_mcp");
    return response;
  };
}

export async function probeRemoteMcpEndpoint(
  endpointUrl: string,
  headers: Record<string, string> = {},
  timeoutMs = DEFAULT_MCP_PROBE_TIMEOUT_MS,
  networkDeps: RemoteMcpProbeNetworkDeps = {},
): Promise<RemoteMcpProbeResult> {
  const client = new Client({ name: "somic-mcp-probe", version: "1.0.0" });
  let transport: StreamableHTTPClientTransport | null = null;
  let signInChallenged = false;
  let challengeMetadataUrl: string | null = null;

  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const pinnedFetch = await createPinnedRemoteMcpFetch(endpointUrl, signal, networkDeps);
    // A 401 that points to protected-resource metadata (RFC 9728) asks for OAuth
    // sign-in. Spec-following servers send it on every 401, a wrong key included,
    // so it only means "sign in" when the person sent no key at all.
    const fetchNotingSignIn: FetchLike = async (input, init) => {
      const response = await pinnedFetch(input, init);
      const advertised =
        response.status === 401 ? extractWWWAuthenticateParams(response).resourceMetadataUrl : undefined;
      if (advertised) {
        signInChallenged = true;
        challengeMetadataUrl = advertised.toString();
      }
      return response;
    };
    transport = new StreamableHTTPClientTransport(new URL(endpointUrl), {
      fetch: fetchNotingSignIn,
      requestInit: {
        signal,
        headers: {
          ...headers,
          "User-Agent": "Awesomic-Studio-MCP-Probe/1.0",
        },
      },
    });
    await client.connect(transport, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
    const result = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema, {
      timeout: timeoutMs,
      maxTotalTimeout: timeoutMs,
    });
    const tools = result.tools
      .map((tool) => ({
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description.slice(0, 500) } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      toolNames: tools.map((tool) => tool.name),
      tools,
      ...(transport.protocolVersion ? { protocolVersion: transport.protocolVersion } : {}),
    };
  } catch (err) {
    const classified = classifyRemoteMcpProbeFailure(err);
    const sentCredentials = Object.keys(headers).length > 0;
    const failure =
      classified === "auth_rejected" && signInChallenged && !sentCredentials ? "sign_in_required" : classified;
    log.info("Remote MCP probe failed", { failure, detail: redactProbeError(err) });
    throw new RemoteMcpProbeError(failure, failure === "sign_in_required" ? challengeMetadataUrl : null);
  } finally {
    await transport?.close().catch(() => undefined);
  }
}

function redactProbeError(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  return message.replace(/https?:\/\/[^\s)]+/g, "[remote-mcp-endpoint]");
}
