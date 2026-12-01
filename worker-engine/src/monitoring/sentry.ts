import type { BunOptions, ErrorEvent, EventHint } from "@sentry/bun";
import * as Sentry from "@sentry/bun";
import { scrubConnectTokens } from "@/connect/scrub.ts";
import { CREDENTIAL_QUERY_PARAMS, redactUrlSecrets, redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";
import { maskDeepWithActiveTurnSecrets, maskWithActiveTurnSecrets } from "@/shared/turn-secret-mask.ts";

export interface SentryConfig {
  enabled: boolean;
  dsn: string;
  environment: string;
  release: string | undefined;
  tracesSampleRate: number;
  enableLogs: boolean;
  sendDefaultPii: boolean;
}

const DEFAULT_TRACES_SAMPLE_RATE = 0.1;

let initialized = false;
let activeConfig: SentryConfig = resolveSentryConfig(process.env);

function envString(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function envBoolean(env: Record<string, string | undefined>, key: string, fallback: boolean): boolean {
  const value = envString(env, key)?.toLowerCase();
  if (value === undefined) return fallback;
  return value === "1" || value === "true" || value === "yes";
}

function envSampleRate(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const value = envString(env, key);
  if (value === undefined) return fallback;

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(1, Math.max(0, parsed));
}

export function resolveSentryConfig(env: Record<string, string | undefined>): SentryConfig {
  const dsn = envString(env, "SENTRY_DSN") ?? "";
  const enabled = Boolean(dsn) && envBoolean(env, "SENTRY_ENABLED", true);
  const environment = envString(env, "SENTRY_ENVIRONMENT") ?? envString(env, "NODE_ENV") ?? "development";
  const release =
    envString(env, "SENTRY_RELEASE") ?? envString(env, "VERCEL_GIT_COMMIT_SHA") ?? envString(env, "GITHUB_SHA");

  return {
    enabled,
    dsn,
    environment,
    release,
    tracesSampleRate: envSampleRate(env, "SENTRY_TRACES_SAMPLE_RATE", DEFAULT_TRACES_SAMPLE_RATE),
    enableLogs: envBoolean(env, "SENTRY_ENABLE_LOGS", true),
    sendDefaultPii: envBoolean(env, "SENTRY_SEND_DEFAULT_PII", false),
  };
}

/**
 * Header names whose VALUE is a credential, matched case-insensitively —
 * mirrors `CREDENTIAL_QUERY_PARAMS` in `shared/redact-url-secrets.ts` but for
 * the header namespace, which has its own vocabulary (`authorization`,
 * `cookie`) rather than query-param names.
 */
const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "anthropic-api-key",
  "openai-api-key",
  "x-goog-api-key",
  "x-figma-token",
  "x-auth-token",
  "x-access-token",
  "x-session-token",
  "x-refresh-token",
  "x-api-token",
  "admin-token",
  // Webhook signatures. `stripe-signature` authenticates the runtime Stripe
  // webhook (`runtime-billing-webhook.ts`), mounted through `withErrorHandler`,
  // so a 500 there would put the signature on a Sentry error event.
  "stripe-signature",
  "x-awesomic-body-sha256",
  "x-hub-signature",
  "x-hub-signature-256",
]);

/**
 * Suffix rule, applied on top of the explicit set above.
 *
 * Two rounds of review each found one more header name missing from a
 * hand-maintained list — first `x-api-key`, then `stripe-signature`. Enumerating
 * loses that race by construction: the set only ever grows after something
 * leaks. So a header whose name *ends* in a credential word is redacted whether
 * or not anyone remembered to list it, and the explicit set above stays for the
 * names this rule cannot catch (`authorization`, `cookie`).
 *
 * Over-redaction is the safe direction here: the cost of blanking a header that
 * turned out to be harmless is a slightly less useful error event, while the
 * cost of missing one is a credential in a third-party system.
 */
const CREDENTIAL_HEADER_SUFFIXES = ["-key", "-token", "-secret", "-signature", "-auth", "-credentials", "-password"];

function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_HEADER_NAMES.has(lower) || CREDENTIAL_HEADER_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** Redact `request.headers`, case-insensitively, in place on a shallow copy. */
function scrubHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return headers;
  const scrubbed: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    scrubbed[name] = isCredentialHeader(name) ? "REDACTED" : scrubConnectTokens(value);
  }
  return scrubbed;
}

/** Redact `request.cookies` — the SDK's already-parsed cookie map, separate from the raw header. */
function scrubCookies(cookies: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!cookies) return cookies;
  const scrubbed: Record<string, string> = {};
  for (const name of Object.keys(cookies)) {
    scrubbed[name] = "REDACTED";
  }
  return scrubbed;
}

/**
 * Redact `request.query_string`. The SDK types this as a string, a plain
 * object, OR a tuple list (`Array<[string, string]>`) — the type used
 * depends on which integration populated the event, so all three shapes are
 * handled or a credential survives in whichever one isn't.
 */
function scrubQueryString(
  queryString: string | Record<string, string> | Array<[string, string]> | undefined,
): string | Record<string, string> | Array<[string, string]> | undefined {
  if (queryString === undefined) return queryString;
  if (typeof queryString === "string") {
    // The Bun server integration keeps the leading `?` (`url.search`) and Sentry's
    // HTTP spans/breadcrumbs write `http.query` with it; a bare query string has
    // none. Without stripping it the first name parses as `?code` and survives.
    const mark = queryString.startsWith("?") ? "?" : "";
    // redactUrlSecrets expects a full URL, so give it one and strip it back off afterward.
    const redacted = redactUrlSecrets(`https://x/?${queryString.slice(mark.length)}`);
    const idx = redacted.indexOf("?");
    return idx === -1 ? mark : `${mark}${redacted.slice(idx + 1)}`;
  }
  if (Array.isArray(queryString)) {
    return queryString.map(([name, value]): [string, string] => [
      name,
      CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase()) ? "REDACTED" : scrubConnectTokens(value),
    ]);
  }
  const scrubbed: Record<string, string> = {};
  for (const [name, value] of Object.entries(queryString)) {
    scrubbed[name] = CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase()) ? "REDACTED" : scrubConnectTokens(value);
  }
  return scrubbed;
}

function scrubRequest(request: NonNullable<ErrorEvent["request"]>): void {
  if (typeof request.url === "string") request.url = scrubConnectTokens(redactUrlSecrets(request.url));
  request.query_string = scrubQueryString(request.query_string);
  request.headers = scrubHeaders(request.headers);
  request.cookies = scrubCookies(request.cookies);
  if (request.data !== undefined) request.data = "REDACTED";
  if (request.env !== undefined) request.env = undefined;
}

// Span/trace data and HTTP breadcrumb data (`url`, `http.query`) that carry a request URL or query.
const URL_DATA_KEYS = new Set(["url", "url.full", "url.query", "http.query", "http.url", "http.target"]);

function scrubUrlData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const key of URL_DATA_KEYS) {
    const value = data[key];
    if (typeof value !== "string") continue;
    data[key] = scrubConnectTokens(
      key === "url.query" || key === "http.query" ? String(scrubQueryString(value) ?? "") : redactUrlSecrets(value),
    );
  }
}

/** HTTP breadcrumbs ride on both error and transaction events and keep the raw query. */
function scrubBreadcrumbUrls(breadcrumbs: ErrorEvent["breadcrumbs"]): void {
  for (const breadcrumb of breadcrumbs ?? []) {
    scrubUrlData(breadcrumb.data as Record<string, unknown> | undefined);
    if (typeof breadcrumb.message === "string") breadcrumb.message = redactUrlSecretsInText(breadcrumb.message);
  }
}

/**
 * Scrub every credential-bearing field on an outgoing Sentry error event.
 *
 * `sendDefaultPii: false` suppresses the SDK's default *write* of some of
 * these fields, not the *read*: the request-data integration's include
 * resolver hardcodes `data: true` and copies the body unfiltered regardless.
 * This closes the error-event half of the gap; `scrubSentryTransaction` below
 * applies the same request scrub to sampled transactions and their URL data.
 *
 * Exported (not just used internally) so a test can drive the exact registered
 * hook through the real init path, per the acceptance bar, rather than a
 * hand-rolled copy of this logic.
 */
export function scrubSentryErrorEvent(event: ErrorEvent, _hint: EventHint): ErrorEvent | null {
  if (event.request) scrubRequest(event.request);

  if (typeof event.message === "string") {
    event.message = scrubConnectTokens(maskWithActiveTurnSecrets(redactUrlSecretsInText(event.message)));
  }

  if (event.exception?.values) {
    for (const exception of event.exception.values) {
      if (typeof exception.value === "string") {
        exception.value = scrubConnectTokens(maskWithActiveTurnSecrets(redactUrlSecretsInText(exception.value)));
      }
    }
  }

  // A running turn's GitHub token and keychain values, wherever an error carried them.
  if (event.extra) event.extra = maskDeepWithActiveTurnSecrets(event.extra);
  if (event.contexts) event.contexts = maskDeepWithActiveTurnSecrets(event.contexts);
  scrubBreadcrumbUrls(event.breadcrumbs);
  if (event.breadcrumbs) event.breadcrumbs = maskDeepWithActiveTurnSecrets(event.breadcrumbs);

  return event;
}

type BeforeSendTransaction = NonNullable<BunOptions["beforeSendTransaction"]>;
type SentryTransactionEvent = Parameters<BeforeSendTransaction>[0];

/** Scrub credential-bearing request and URL fields from sampled transactions, spans and breadcrumbs. */
export function scrubSentryTransaction(event: SentryTransactionEvent): SentryTransactionEvent | null {
  if (event.request) scrubRequest(event.request);
  if (typeof event.transaction === "string") {
    event.transaction = scrubConnectTokens(redactUrlSecrets(event.transaction));
  }
  scrubUrlData(event.contexts?.trace?.data as Record<string, unknown> | undefined);
  for (const span of event.spans ?? []) scrubUrlData(span.data as Record<string, unknown> | undefined);
  scrubBreadcrumbUrls(event.breadcrumbs);
  return event;
}

/**
 * The `BunOptions` actually handed to `Sentry.init` on the most recent
 * `initSentry()` call — including the registered `beforeSend`. `sentry.ts`
 * self-invokes `initSentry()` at import time and early-returns once
 * initialized, with no accessor for the resolved options; tests need one to
 * drive the ACTUAL registered hook (not a hand-rolled copy) through the real
 * init path rather than a hand-rolled copy of it.
 */
let lastInitOptions: BunOptions | undefined;

export function getLastInitOptions(): BunOptions | undefined {
  return lastInitOptions;
}

export function initSentry(config: SentryConfig = activeConfig): void {
  activeConfig = config;

  const options: BunOptions = {
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    tracesSampleRate: config.tracesSampleRate,
    enableLogs: config.enableLogs,
    sendDefaultPii: config.sendDefaultPii,
    beforeSend: scrubSentryErrorEvent,
    beforeSendTransaction: scrubSentryTransaction,
    integrations: (defaultIntegrations) => [
      ...defaultIntegrations,
      Sentry.bunRuntimeMetricsIntegration(),
      Sentry.captureConsoleIntegration({ levels: ["error", "warn"] }),
    ],
  };
  lastInitOptions = options;

  if (initialized || !config.enabled) return;

  Sentry.init(options);
  initialized = true;
}

export function isSentryInitialized(): boolean {
  return initialized;
}

export function shouldCaptureRequestError(statusCode: number): boolean {
  return initialized && statusCode >= 500;
}

/**
 * Open one Sentry isolation scope per request, so everything captured while
 * handling it — including the error handler's own `captureRequestError` — sees
 * the same scope, and two concurrent requests never see each other's.
 *
 * The pairing with `setSentryRequestUser` is the whole design, and the reason
 * it is split in two. Routes are wired as
 * `withErrorHandler(withAuth(handler))`: auth resolves the user INSIDE, then a
 * 5xx propagates OUTWARD to the error handler, which is where the Issue is
 * actually filed. A helper that both opened the scope and set the user around
 * the handler would therefore file every Issue after its own scope had closed,
 * reporting `user: null` — verified against a live worker before this split.
 * So the outer wrapper owns the scope and the inner one only writes into it.
 *
 * Scope state is per-async-context, not per-call, so the isolation is what
 * keeps a bare `setUser` from making two overlapping requests both report
 * whoever wrote last — an Issue attributed to the WRONG person rather than to
 * nobody. Measured on `@sentry/bun` 10.63 with two interleaved failing
 * requests: without this, `[null, null]`; with it, `[fast, slow]`.
 */
export function withSentryRequestScope<T>(work: () => T): T {
  if (!Sentry.getClient()) return work();

  return Sentry.withIsolationScope(() => work());
}

/**
 * Attach the acting user to the request's isolation scope.
 *
 * Writes to the scope `withSentryRequestScope` opened, so an Issue filed later
 * in the same request — after the handler threw and unwound to the error
 * handler — still carries the person.
 *
 * Without a user on the scope every Issue reports `userCount: 0`, which makes
 * the weekly KPI — the SHARE of users who hit a failure — impossible to compute
 * from Sentry at all: the numerator groups fine, the denominator is always zero.
 *
 * The id alone travels. `sendDefaultPii` stays false and `scrubSentryErrorEvent`
 * strips identifying request data, so sending the email or name here would
 * reintroduce exactly what those two exist to keep out — and the id is all a
 * `userCount` needs. An empty id (the anonymous context) clears the user rather
 * than pinning a bogus `""` onto the events this request files.
 */
export function setSentryRequestUser(userId: string | null | undefined): void {
  if (!Sentry.getClient()) return;

  try {
    Sentry.getIsolationScope().setUser(userId ? { id: userId } : null);
  } catch {
    // Observability must never break request handling.
  }
}

export function captureRequestError(err: unknown, req: Request, statusCode: number, redactedUrl: string): void {
  if (!shouldCaptureRequestError(statusCode)) return;

  try {
    Sentry.withScope((scope) => {
      scope.setTag("http.method", req.method);
      scope.setTag("http.status_code", String(statusCode));
      scope.setContext("request", {
        method: req.method,
        url: redactedUrl,
        status_code: statusCode,
      });
      Sentry.captureException(err);
    });
  } catch {
    // Observability must never break request handling.
  }
}

/**
 * File one Sentry Issue for a failure that happens outside any request, which
 * `captureRequestError` never sees and the logger only sends to the Logs
 * dataset (it writes stderr, not `console`, so console capture misses it too).
 *
 * Every occurrence groups into the one Issue named by `message`, so an alert
 * can count them; `tags` are searchable identifiers and numbers, `detail` holds
 * free text such as the provider's error. `warning` files an expected refusal
 * that stays searchable without paging anyone; a fault keeps `error`. `groupBy`
 * replaces the message as the fingerprint when the message carries a
 * per-occurrence id (so Sentry's Dedupe never drops a different occurrence).
 */
export function captureWorkerIssue(
  message: string,
  tags: Record<string, string | number | boolean | null>,
  detail: Record<string, unknown> = {},
  level: "warning" | "error" = "error",
  /** Groups under this instead of `message`, for a message that carries a per-occurrence id. */
  groupBy: string = message,
): void {
  if (!Sentry.getClient()) return;

  try {
    Sentry.withScope((scope) => {
      scope.setLevel(level);
      scope.setFingerprint([groupBy]);
      for (const [key, value] of Object.entries(tags)) {
        if (value !== null) scope.setTag(key, String(value));
      }
      scope.setContext("detail", detail);
      Sentry.captureMessage(message);
    });
  } catch {
    // Observability must never break the work it reports on.
  }
}

export function emitSentryLog(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  attributes: Record<string, unknown>,
): void {
  if (!initialized || !activeConfig.enableLogs) return;

  try {
    Sentry.logger[level](message, attributes);
  } catch {
    // Observability must never break logging.
  }
}

export async function flushSentry(timeoutMs = 2000): Promise<boolean> {
  if (!initialized) return true;
  return Sentry.flush(timeoutMs);
}

initSentry();
