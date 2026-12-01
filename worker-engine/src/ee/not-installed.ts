// Not in the open-source edition. Private source: same path.
//
// Shared helper for hand stubs of hidden API modules (the editions guide). A hidden route
// keeps its path and answers 404 with the `x-oss-edition: not-installed` marker, so clients and
// the parity check can tell "not in this edition" from "no such route".

export const OSS_EDITION_HEADER = "x-oss-edition";
export const OSS_EDITION_NOT_INSTALLED = "not-installed";

export function notInstalledResponse(): Response {
  return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND", statusCode: 404 }), {
    status: 404,
    headers: { "content-type": "application/json", [OSS_EDITION_HEADER]: OSS_EDITION_NOT_INSTALLED },
  });
}

export function notInstalledHandler(..._args: unknown[]): Response {
  return notInstalledResponse();
}

/** `{ name: handler }` for every exported handler name a hidden route module had. */
export function notInstalledHandlers<const Name extends string>(
  names: readonly Name[],
): Record<Name, typeof notInstalledHandler> {
  return Object.fromEntries(names.map((name) => [name, notInstalledHandler])) as Record<
    Name,
    typeof notInstalledHandler
  >;
}

// Each hide row lists only its own block's handler names below its header.
// --- ee-admin (H1) ---
/** Async twin of `notInstalledHandler` for call sites typed `(req, ctx) => Promise<Response>`. */
export async function notInstalledAsyncHandler(..._args: unknown[]): Promise<Response> {
  return notInstalledResponse();
}

/** `{ name: async handler }` for hidden handler factories whose callers expect a promise. */
export function notInstalledAsyncHandlers<const Name extends string>(
  names: readonly Name[],
): Record<Name, typeof notInstalledAsyncHandler> {
  return Object.fromEntries(names.map((name) => [name, notInstalledAsyncHandler])) as Record<
    Name,
    typeof notInstalledAsyncHandler
  >;
}
// --- ee-billing (H2) ---
// --- ee-marketplace (H3) ---
export const MARKETPLACE_OAUTH_HANDLERS = ["handleSocialStart", "handleSocialCallback", "handleSocialStatus"] as const;
// --- ee-support (H3) ---
