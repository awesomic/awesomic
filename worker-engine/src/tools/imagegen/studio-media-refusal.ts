import { BROKER_UPSTREAM_RESPONSE_HEADER } from "@/sandbox/proxy/upstream-transport-contract.ts";
import { parseBrokerResponseBody } from "../broker-response.ts";

/** True when the OpenRouter base URL is Studio's media broker (a `/proxy/…` path), not openrouter.ai. */
export function isBrokeredOpenRouterBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).pathname.includes("/proxy/");
  } catch {
    return baseUrl.includes("/proxy/");
  }
}

/**
 * Studio's media broker refused the request itself — the person's budget, the
 * team's model list, a turn that may not spend on media — rather than relaying
 * a provider answer. The message is the broker's plain-language reason, which
 * already says whether a retry can help.
 */
export class StudioMediaRefusalError extends Error {
  constructor(
    readonly status: number,
    reason: string,
  ) {
    super(reason);
    this.name = "StudioMediaRefusalError";
  }
}

/**
 * True when Studio's media broker wrote this answer itself. The broker marks
 * every relayed provider answer with BROKER_UPSTREAM_RESPONSE_HEADER, so a
 * brokered answer without it is Studio's; a direct call is always the provider's.
 */
export function isStudioBrokerAnswer(response: { headers: Headers }, baseUrl: string): boolean {
  return isBrokeredOpenRouterBaseUrl(baseUrl) && !response.headers.has(BROKER_UPSTREAM_RESPONSE_HEADER);
}

/**
 * The broker's own refusal in a failed answer, or null when the provider
 * answered or Studio gave no reason. The reason rides in OpenRouter's envelope
 * shape, `{ error: { code, message } }`; the code leads the message so the
 * agent and a transcript search both see the stable name.
 */
export function studioMediaRefusal(
  response: { status: number; headers: Headers },
  raw: string,
  baseUrl: string,
): StudioMediaRefusalError | null {
  if (!isStudioBrokerAnswer(response, baseUrl)) return null;
  const body = parseBrokerResponseBody(response, raw);
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  if (typeof error !== "object" || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof message !== "string" || message.trim() === "") return null;
  const reason = message.trim();
  return new StudioMediaRefusalError(
    response.status,
    typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? `${code}: ${reason}` : reason,
  );
}
