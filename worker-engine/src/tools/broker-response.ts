/**
 * One place that turns an upstream HTTP body into either its JSON value or a
 * named, diagnosable failure.
 *
 * Every tool client that calls a host endpoint (memory, projects, project
 * files, site management, templates RAG, video studio, app runtime, browse)
 * and every client that renders an upstream error body into a message
 * (image and video generation, storyboard drafts) used to re-derive this. When
 * the answer was not JSON — a gateway's HTML 502 page is the common case —
 * they pasted up to 200 characters of markup, the entire page, or nothing at
 * all, so the agent and the person could not tell an outage from a wrong host.
 */

/** The shape every broker client returns when the body was not JSON. */
export interface BrokerResponseFailure {
  error: "bad_broker_response";
  /** HTTP status the broker actually answered with. */
  status: number;
  /** Content type as sent, or `null` when the broker omitted the header. */
  content_type: string | null;
  /** Human-readable summary naming the body kind, never raw markup. */
  message: string;
}

/** Bounded so a runaway body cannot reach a transcript or a log line. */
const MAX_BODY_SNIPPET = 200;

/**
 * Failures this module built. Identity, not the `error` string, decides
 * `isBrokerResponseFailure`, so a JSON payload that happens to carry the same
 * error code is never mistaken for an unparsed body.
 */
const produced = new WeakSet<object>();

function bodyKind(raw: string, contentType: string | null): string | null {
  const declared = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared === "text/html" || /^\s*(<!doctype html|<html\b)/i.test(raw)) return "an HTML page";
  if (declared === "text/xml" || declared === "application/xml") return "an XML document";
  if (raw.trim() === "") return "an empty body";
  return null;
}

/**
 * Describe why a broker body could not be parsed, naming the body's kind rather
 * than pasting it. A snippet is kept only when the shape is unrecognised, which
 * is the one case where the bytes themselves are the evidence.
 */
export function describeBrokerResponseFailure(input: {
  status: number;
  contentType: string | null;
  raw: string;
}): BrokerResponseFailure {
  const kind = bodyKind(input.raw, input.contentType);
  const declared = input.contentType ?? "no content-type";
  const message = kind
    ? `The service answered HTTP ${input.status} with ${kind} (${declared}) instead of JSON.`
    : `The service answered HTTP ${input.status} with ${declared} that is not valid JSON: ${input.raw
        .slice(0, MAX_BODY_SNIPPET)
        .trim()}`;
  const failure: BrokerResponseFailure = {
    error: "bad_broker_response",
    status: input.status,
    content_type: input.contentType,
    message,
  };
  produced.add(failure);
  return failure;
}

/**
 * Parse a broker body, or return the named failure. Callers keep their own
 * `ok`/status handling; this owns only "was it a JSON object or array, and if
 * not, what was it".
 */
export function parseBrokerResponseBody(response: { status: number; headers: Headers }, raw: string): unknown {
  const contentType = response.headers.get("content-type");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return describeBrokerResponseFailure({ status: response.status, contentType, raw });
  }
  if (typeof value === "object" && value !== null) return value;
  // `null` or a bare primitive is valid JSON but no client's answer: reading a
  // field off it crashes, and passing it on reports "null" as a success.
  const failure: BrokerResponseFailure = {
    error: "bad_broker_response",
    status: response.status,
    content_type: contentType,
    message: `The service answered HTTP ${response.status} with ${value === null ? "JSON null" : `a JSON ${typeof value}`} (${contentType ?? "no content-type"}) instead of a JSON object: ${raw.slice(0, MAX_BODY_SNIPPET).trim()}`,
  };
  produced.add(failure);
  return failure;
}

/** True when a parsed body is the failure this module produced, never a JSON payload. */
export function isBrokerResponseFailure(body: unknown): body is BrokerResponseFailure {
  return typeof body === "object" && body !== null && produced.has(body);
}

/**
 * A failed response's body, fit for an error message. Markup and empty bodies
 * are named instead of pasted; JSON and plain text are already readable and
 * stay as sent, unbounded — callers parse that JSON for the provider's reason
 * (video submit rejections), so cutting it would lose the reason. For clients
 * whose error is a string rather than a parsed body.
 */
export function readableResponseBody(response: { status: number; headers: Headers }, raw: string): string {
  const body = parseBrokerResponseBody(response, raw);
  if (!isBrokerResponseFailure(body)) return raw;
  return bodyKind(raw, body.content_type) ? body.message : raw;
}

/**
 * What a timed-out broker call did, as far as the agent's retry is concerned:
 * a call that only reads (or prepares) changes nothing and is retried as is;
 * a call that changes state may still be running on the host, so the agent is
 * told how to check before a retry repeats it.
 */
export type BrokerCallEffect = { changesState: false } | { changesState: true; howToCheck: string };

/**
 * The agent-facing reason a broker call got no answer at all. A tool client's
 * `AbortSignal.timeout` firing only means the client stopped waiting: the host
 * keeps running the action (a site publish went live after the agent read
 * "The operation timed out." on 29.10). Any other failure keeps its own message.
 */
export function brokerNoAnswerMessage(error: unknown, timeoutMs: number, effect: BrokerCallEffect): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    const noAnswer = `Studio did not answer within ${Math.round(timeoutMs / 1000)} s.`;
    return effect.changesState
      ? `${noAnswer} The action may still be running. ${effect.howToCheck}`
      : `${noAnswer} This call changes nothing, so it can simply be retried.`;
  }
  return error instanceof Error ? error.message : String(error);
}
