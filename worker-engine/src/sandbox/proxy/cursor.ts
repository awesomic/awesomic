// Not in the open-source edition. Private source: same path.
// The Cursor broker route is not here; a request gets the private broker's answer to a missing token.

export async function handleCursorProxy(_req: Request, _deps: unknown): Promise<Response> {
  return new Response("missing token", { status: 401 });
}
