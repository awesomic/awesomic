import { ApiError } from "../api/client";

/** Return undefined when the failure is not an ApiError and belongs to another reporting policy. */
export function shouldReportApiError(error: unknown): boolean | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.kind === "schema_mismatch") return true;
  if (typeof error.status !== "number" || !Number.isFinite(error.status)) return true;
  // Only a real 4xx response is a routine outcome the user caused. Anything else —
  // a 5xx, or a synthetic status the transport invented for a failure it never got a
  // response for (`status: 0` from an XHR `onerror`, see api/files.ts) — is ours.
  return !(error.status >= 400 && error.status < 500);
}
