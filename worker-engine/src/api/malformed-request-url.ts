/**
 * The response a malformed request target receives.
 *
 * `MALFORMED_REQUEST_URL_STATUS` is wire-visible: an external scanner sending
 * an authority-form target (`CONNECT 1.1.1.1:80`) or any other target Bun
 * cannot resolve into an absolute URL gets this status, and nothing else.
 */
export const MALFORMED_REQUEST_URL_STATUS = 400;

/**
 * The only schemes a Bun request target can legitimately carry.
 *
 * Bun normalizes every well-formed request target - origin-form, absolute-form,
 * and an authority-form target with a bare numeric host - into an
 * `http:`/`https:` URL against the listening origin. Anything else is not a
 * request URL: an authority-form target such as `CONNECT example.com:443`
 * PARSES, but as an opaque URL whose scheme is the attacker's authority
 * (`example.com:`) and whose pathname is its port (`443`). Accepting that
 * would hand routing an attacker-shaped pathname, so the scheme check - not
 * merely a successful parse - is what makes this guard closed.
 */
const ALLOWED_REQUEST_URL_PROTOCOLS = new Set(["http:", "https:"]);

const MALFORMED_REQUEST_URL_BODY = JSON.stringify({
  error: "BadRequest",
  code: "MALFORMED_REQUEST_URL",
  message: "Malformed request URL",
  statusCode: MALFORMED_REQUEST_URL_STATUS,
});

export function parseRequestUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  return ALLOWED_REQUEST_URL_PROTOCOLS.has(parsed.protocol) ? parsed : null;
}

export function malformedRequestUrlResponse(): Response {
  return new Response(MALFORMED_REQUEST_URL_BODY, {
    status: MALFORMED_REQUEST_URL_STATUS,
    headers: { "Content-Type": "application/json" },
  });
}
