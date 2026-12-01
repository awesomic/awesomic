/**
 * One request id per HTTP request: the caller's `x-request-id`, else a fresh UUID. The server
 * assigns it once on arrival and echoes it in the response header; handlers read the same value
 * for their log lines, so a log line and the response a user reports carry one id.
 */

const REQUEST_IDS = new WeakMap<Request, string>();

export function assignRequestId(req: Request): string {
  const id = req.headers.get("x-request-id") ?? crypto.randomUUID();
  REQUEST_IDS.set(req, id);
  return id;
}

/** The id `assignRequestId` gave this request; a request that never passed the server gets one now. */
export function requestIdOf(req: Request): string {
  return REQUEST_IDS.get(req) ?? assignRequestId(req);
}
