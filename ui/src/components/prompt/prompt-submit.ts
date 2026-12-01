export function hasPromptSubmitPayload(content: string, attachmentCount: number): boolean {
  return content.trim().length > 0 || attachmentCount > 0;
}

/** Code the worker's message route answers with while a chat's turn is accepted but not started yet. */
const TURN_NOT_STARTED_CONFLICT_CODE = "IDEMPOTENCY_CONFLICT";

/**
 * True when the server refused a follow-up because the chat's current turn has
 * not started yet. Only a running turn can hold a follow-up on the server, so
 * the composer keeps this one until that turn ends. Reads the `ApiError` shape
 * (`status` and parsed `body`) rather than its class, so it holds across module
 * copies.
 */
export function isTurnNotStartedConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, body } = error as { status?: unknown; body?: unknown };
  return (
    status === 409 &&
    typeof body === "object" &&
    body !== null &&
    (body as { code?: unknown }).code === TURN_NOT_STARTED_CONFLICT_CODE
  );
}
