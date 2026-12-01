export const BROKER_UPSTREAM_PRECONNECT_ERROR = "broker_upstream_preconnect_failed";
export const BROKER_UPSTREAM_TRANSPORT_ERROR = "broker_upstream_transport_failed";

/**
 * Set by the media broker on every response it relays from the upstream
 * provider. A brokered response without it was written by the broker itself,
 * so a client can tell a Studio rejection from a provider rejection without
 * guessing from the body.
 */
export const BROKER_UPSTREAM_RESPONSE_HEADER = "x-studio-upstream-response";

/** Who rejected a media request: Studio's own broker or the upstream provider. */
export const MEDIA_REJECTION_SOURCES = ["studio_broker", "provider"] as const;
export type MediaRejectionSource = (typeof MEDIA_REJECTION_SOURCES)[number];

export type BrokerUpstreamTransportError =
  | typeof BROKER_UPSTREAM_PRECONNECT_ERROR
  | typeof BROKER_UPSTREAM_TRANSPORT_ERROR;

export type BrokerUpstreamFailurePhase = "pre_connect" | "transport_unknown";

export interface UpstreamTransportClassification {
  error: BrokerUpstreamTransportError;
  failurePhase: BrokerUpstreamFailurePhase;
  errorCode: string;
}

const PRECONNECT_ERROR_CODES = new Set(["ConnectionRefused", "FailedToOpenSocket"]);
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const UNKNOWN_ERROR_CODE = "UnknownError";

function errorCodeFrom(error: unknown): string {
  if (typeof error !== "object" || error === null) return UNKNOWN_ERROR_CODE;
  const directCode = "code" in error ? (error as { code?: unknown }).code : undefined;
  const cause =
    "cause" in error && typeof (error as { cause?: unknown }).cause === "object"
      ? (error as { cause?: { code?: unknown } }).cause
      : undefined;
  const candidate = directCode ?? cause?.code;
  return typeof candidate === "string" && SAFE_ERROR_CODE_RE.test(candidate) ? candidate : UNKNOWN_ERROR_CODE;
}

export function classifyUpstreamTransportError(error: unknown): UpstreamTransportClassification {
  const errorCode = errorCodeFrom(error);
  if (PRECONNECT_ERROR_CODES.has(errorCode)) {
    return {
      error: BROKER_UPSTREAM_PRECONNECT_ERROR,
      failurePhase: "pre_connect",
      errorCode,
    };
  }
  return {
    error: BROKER_UPSTREAM_TRANSPORT_ERROR,
    failurePhase: "transport_unknown",
    errorCode,
  };
}

export function parseBrokerUpstreamTransportError(raw: unknown): BrokerUpstreamTransportError | null {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    !Object.hasOwn(raw, "error") ||
    Object.keys(raw).length !== 1
  ) {
    return null;
  }
  const error = (raw as { error?: unknown }).error;
  return error === BROKER_UPSTREAM_PRECONNECT_ERROR || error === BROKER_UPSTREAM_TRANSPORT_ERROR ? error : null;
}
