/**
 * In-process HTTP test helper.
 *
 * `fetchInProcess(server, path, init)` calls the Bun.serve handler directly —
 * no TCP socket, no random port management, no `fetch(localhost:NNNN/...)`
 * round-trip overhead. Drops ~5–10 ms per request × hundreds of tests.
 *
 * Usage:
 *
 *   const server = createServer({ … });
 *   const res = await fetchInProcess(server, "/auth/me", {
 *     method: "GET",
 *     headers: { Authorization: `Bearer ${token}` },
 *   });
 *   expect(res.status).toBe(200);
 *   expect(res.body.user.email).toBe("…");
 *
 * Body parsing follows the response's `content-type`:
 *   - `application/json*` → parsed JSON
 *   - `text/event-stream` → raw text (caller decides)
 *   - everything else     → text
 *
 * Pass `parseJson: false` to opt out of JSON parsing for endpoints that
 * return streamed JSON or other non-standard bodies.
 *
 * NOT a drop-in for tests that exercise real socket lifecycle (keep-alive,
 * connection limits, TLS) — those still need a real bound port.
 */

import type { ServerInstance } from "@/api/server.ts";

/**
 * Minimal callable shape used by `helpers.ts`. Returns the raw Response so
 * callers can pull body via `.json()` / `.text()` / `.body` as needed.
 */
export type FetchAdapter = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Normalise a path or full URL to an absolute URL the Bun.serve handler will
 * accept. The hostname is meaningless for in-process delivery — handlers see
 * the URL via `req.url` only for path matching.
 */
function toLocalUrl(path: string): string {
  if (path.startsWith("http")) return path;
  return `http://test${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Build a `FetchAdapter` that drives `server.server.fetch(req)` directly.
 * Drop-in replacement for `(path, init) => fetch(\`${baseUrl}${path}\`, init)`
 * when migrating away from TCP-bound test servers.
 */
export function createFetchAdapter(server: ServerInstance): FetchAdapter {
  return async (path, init) => server.server.fetch(new Request(toLocalUrl(path), init));
}

export interface InProcessResponse<TBody = unknown> {
  status: number;
  body: TBody;
  headers: Headers;
}

export interface FetchInProcessOptions extends RequestInit {
  /** Skip auto JSON parse — return raw text body instead. */
  parseJson?: boolean;
  /** Header bag merged into init.headers for ergonomics. */
  headers?: Record<string, string> | HeadersInit;
}

export async function fetchInProcess<TBody = unknown>(
  server: ServerInstance,
  path: string,
  init: FetchInProcessOptions = {},
): Promise<InProcessResponse<TBody>> {
  const req = new Request(toLocalUrl(path), init);
  const res = await server.server.fetch(req);

  const contentType = res.headers.get("content-type") ?? "";
  const wantJson = init.parseJson !== false && contentType.includes("application/json");
  const body = (wantJson ? await res.json() : await res.text()) as TBody;

  return { status: res.status, body, headers: res.headers };
}
