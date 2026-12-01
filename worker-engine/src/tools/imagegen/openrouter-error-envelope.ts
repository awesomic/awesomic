import { describeShape } from "./log-helpers.ts";

/**
 * OpenRouter's error envelope, `{ error: { code, message, metadata } }`, read
 * from a body that arrived with a success status.
 *
 * OpenRouter sends the HTTP status and headers before the model produces
 * anything, and a status is final once sent: a generation that fails after
 * that point — every provider failing, a provider's policy block — comes back
 * as a 200 "whose JSON body holds only an `error` object"
 * (https://openrouter.ai/docs/api-reference/errors). A client that trusts the
 * status takes that body for a success and can only call it malformed.
 */

/**
 * Why a success-status answer carried no usable image: the provider's own
 * error (`provider_error`), no image and no reason (`no_image`), or image data
 * Studio cannot decode (`unreadable_image`).
 */
type OpenRouterResponseErrorKind = "provider_error" | "no_image" | "unreadable_image";

export class OpenRouterResponseError extends Error {
  readonly kind: OpenRouterResponseErrorKind;
  /** The envelope's own code when it carries one, otherwise the HTTP status. */
  readonly status: number;
  /** The success status the answer actually arrived with. */
  readonly httpStatus: number;
  /** Keys, types and lengths of the body — never its values — for the warn log. */
  readonly responseShape: unknown;

  constructor(
    message: string,
    fields: { kind: OpenRouterResponseErrorKind; status?: number; httpStatus: number; raw: unknown },
  ) {
    super(message);
    this.name = "OpenRouterResponseError";
    this.kind = fields.kind;
    this.status = fields.status ?? fields.httpStatus;
    this.httpStatus = fields.httpStatus;
    this.responseShape = describeShape(fields.raw);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The provider's text exactly as sent, only trimmed. It may echo the request's
 * prompt, and redactGenerationError matches those echoes exactly before it
 * collapses whitespace and caps the length, so nothing here may reflow or cut it.
 */
function plainText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The reason inside a provider payload: `error.message`, `message`, or a string `error`. */
function payloadReason(payload: unknown): string {
  if (typeof payload === "string") {
    try {
      return payloadReason(JSON.parse(payload)) || plainText(payload);
    } catch {
      return plainText(payload);
    }
  }
  if (!isRecord(payload)) return "";
  if (isRecord(payload.error)) return plainText(payload.error.message);
  return plainText(payload.message) || plainText(payload.error);
}

/**
 * What the provider behind OpenRouter said: moderation `reasons`, or the
 * provider's original payload in `raw` (its own message when the payload is JSON).
 */
function providerDetail(metadata: unknown): string {
  if (!isRecord(metadata)) return "";
  const reasons = Array.isArray(metadata.reasons) ? metadata.reasons.map(plainText).filter(Boolean).join(", ") : "";
  return reasons || payloadReason(metadata.raw);
}

/**
 * The provider error a success-status body carries, or null when the body is
 * not the envelope. Its message holds the provider's words verbatim: every
 * caller logs, stores or returns it only through redactGenerationError or
 * sanitizeGenerationError (queue/video-error-messages.ts). Only an object
 * `error` counts: a video job record's string `error` is a normal failed-job
 * answer, not an envelope.
 */
export function openRouterErrorEnvelope(raw: unknown, httpStatus: number): OpenRouterResponseError | null {
  if (!isRecord(raw) || !isRecord(raw.error)) return null;
  const { code, message, metadata } = raw.error;
  const status = typeof code === "number" && Number.isInteger(code) ? code : httpStatus;
  const summary = plainText(message);
  const detail = providerDetail(metadata);
  const reason = [summary, detail === summary ? "" : detail].filter(Boolean).join(": ") || "no reason given";
  return new OpenRouterResponseError(`OpenRouter API error (${status}): ${reason}`, {
    kind: "provider_error",
    status,
    httpStatus,
    raw,
  });
}
