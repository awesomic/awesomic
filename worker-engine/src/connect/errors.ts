export const CONNECT_ERROR_CODES = [
  "not_found",
  "scope_missing",
  "run_limit",
  "insufficient_balance",
  "invalid_cursor",
  "file_version_conflict",
  "content_too_large",
  "rate_limited",
  "chat_busy",
  "idempotency_key_reused",
] as const;

export type ConnectErrorCode = (typeof CONNECT_ERROR_CODES)[number];

export class ConnectError extends Error {
  constructor(
    readonly code: ConnectErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

export function connectNotFound(): ConnectError {
  return new ConnectError("not_found", "Resource not found.");
}

export function connectInvalidCursor(): ConnectError {
  return new ConnectError("invalid_cursor", "Cursor is invalid or expired.");
}

