// Not in the open-source edition. Private source: same path.
// No branded app hosts here: the proxy claims no request, and a branded host that reaches the
// not-found path gets the not-installed 404.
import { notInstalledResponse } from "../../ee/not-installed.ts";

export function createVercelAppDomainProxyHandler(_deps: Record<string, unknown>) {
  return async function handle(_req: Request): Promise<Response | null> {
    return null;
  };
}

export function vercelAppDomainNotFoundResponse(_req: Request): Response {
  // Like the private 404, a host that is not (yet) published must never be cached.
  const response = notInstalledResponse();
  response.headers.set("cache-control", "no-store");
  return response;
}
