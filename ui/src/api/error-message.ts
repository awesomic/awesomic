/**
 * Turns an API error body into something a user can read.
 *
 * The worker's canonical error shape is `{error, code, message, statusCode}` —
 * what `WorkerError.toJSON()` and `errorToResponse` produce — and `message` is
 * the human half. But most routes build their `Response` by hand and send only
 * `{error: "..."}`: 172 such bodies against 14 with a `message`. The client
 * read `message` alone, so every one of those showed the user "API error 413"
 * while the actual reason sat unread in `error`.
 *
 * The catch is that the hand-built `error` field carries two different kinds of
 * value. Some are human sentences ("User not found"). Some are machine codes
 * ("payload_too_large", "unsupported_media_type") that must never be shown to a
 * user as-is. So this reads the shape rather than matching a list of known
 * codes: a list would go stale the moment a route adds the 26th code, and the
 * user would be back to "API error 413" — or worse, reading an identifier.
 */

/** A short human sentence, as opposed to a machine identifier. */
function isHumanText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Prose has spaces: "User not found", "Not Found", "Invalid signature".
  // A single token never does, and every single-token value in the API is an
  // identifier of some kind — lower_snake_case ("payload_too_large") or
  // PascalCase ("InvalidAction") — so none of them is text for a user.
  return /\s/.test(trimmed);
}

/**
 * `payload_too_large` -> `Payload too large`. Only ever applied to a value
 * already identified as a machine code, so no prose is reshaped.
 */
function humanizeCode(code: string): string {
  const words = code.trim().split("_").filter(Boolean);
  if (words.length === 0) return code;
  const [first, ...rest] = words as [string, ...string[]];
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

function readString(body: unknown, key: string): string | null {
  if (!body || typeof body !== "object") return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The user-facing message for an error body, or `null` when the body carries
 * nothing readable and the caller should fall back to the status code.
 *
 * `message` wins when present: it is the field the canonical shape reserves for
 * exactly this, and a route that sets both meant the `message`.
 */
export function apiErrorMessage(body: unknown): string | null {
  const message = readString(body, "message");
  if (message) return message;

  const error = readString(body, "error");
  if (!error) return null;
  if (isHumanText(error)) return error;

  // A single token, so an identifier of some kind. `lower_snake_case` reads
  // fine once split into words. Anything starting with a capital is a name,
  // not a phrase — `WorkerError.toJSON()` puts its *class name* here
  // ("WorkerError", "InternalError"), and routes send things like
  // "InvalidAction" — and a name has no readable form, so those fall back to
  // the status code. Every canonical body carries a `message` anyway, so
  // reaching this line with one means the message was missing too.
  if (/^[A-Z]/.test(error)) return null;
  return humanizeCode(error);
}
