/**
 * Headers Studio's own ingress adds: a CDN edge (`cf-*`, `cdn-loop`,
 * `true-client-ip`) and the reverse proxy in front of the worker (`x-forwarded-*`,
 * `x-real-ip`, `forwarded`, `via`). They describe the hop INTO Studio, never the
 * request to the provider: forwarded upstream they leak the end user's address, and
 * a Cloudflare-fronted provider (Anthropic) refuses its own CF-Connecting-IP as a
 * loop (403, error 1000). The caller's remaining headers pass on purpose: the CLI
 * sets API headers Studio does not enumerate (`anthropic-*`, `x-stainless-*`,
 * `user-agent`), and each broker replaces the credential header itself.
 */
const INGRESS_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "cdn-loop",
  "true-client-ip",
  "x-real-ip",
  "forwarded",
  "via",
]);

export function withoutIngressHeaders(headers: Headers): void {
  const ingress: string[] = [];
  headers.forEach((_value, name) => {
    if (name.startsWith("cf-") || name.startsWith("x-forwarded-") || INGRESS_REQUEST_HEADERS.has(name)) {
      ingress.push(name);
    }
  });
  for (const name of ingress) headers.delete(name);
}
