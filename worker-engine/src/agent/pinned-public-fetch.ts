import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";
import {
  isRedirectResponse,
  type PinnedLookup,
  pinnedHostname,
  pinnedRequest,
  resolvePinnedAddress,
} from "@/security/pinned-request.ts";

const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

export interface PinnedPublicFetchDeps {
  lookup?: PinnedLookup;
  fetch?: FetchLike;
  /** Largest response body read; 256 KiB unless the caller downloads files. */
  maxBodyBytes?: number;
}

/**
 * The fetch every server-side OAuth call uses (discovery, DCR, exchange, refresh,
 * revoke), and the image tools use to download an AVIF reference: each request is
 * validated, resolved and pinned on its own through the shared `pinned-request`
 * primitive, because discovery legitimately spans the resource and
 * authorization-server origins; on top it caps time and body size.
 */
export function createPinnedPublicFetch(deps: PinnedPublicFetchDeps = {}): FetchLike {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_BODY_BYTES;
  return async (input, init = {}) => {
    const requestSignal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestUrl = new URL(input);
    const policy = validateRemoteMcpUrl(requestUrl.toString());
    if (!policy.ok) throw new Error(`invalid public URL: ${policy.reason}`);
    const resolution = await resolvePinnedAddress(pinnedHostname(requestUrl), {
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      signal: requestSignal,
    });
    if (resolution.kind !== "pinned") throw new Error("reserved address");
    const request = pinnedRequest(requestUrl, resolution.pinned, init, requestSignal);
    const response = await fetchImpl(request.url, request.init);
    if (isRedirectResponse(response)) throw new Error("redirect response rejected");
    if (response.body) {
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBodyBytes) {
          await reader.cancel();
          throw new Error("response body exceeds limit");
        }
        chunks.push(next.value);
      }
      const merged = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new Response(merged, response);
    }
    return response;
  };
}
