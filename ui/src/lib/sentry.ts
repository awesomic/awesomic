import * as Sentry from "@sentry/react";
import type { ErrorInfo } from "react";
import { APP_SURFACE_TAG, currentAppSurface } from "./app-surface";
import { scrubEmailConfirmationToken } from "./email-confirm-token";
import { scrubQrFragment } from "./qr-login-fragment";
import { shouldReportApiError } from "./sentry-api-error";

export interface ClientSentryConfig {
  enabled: boolean;
  dsn: string;
  environment: string;
  release: string | undefined;
  tracesSampleRate: number;
  replaysSessionSampleRate: number;
  replaysOnErrorSampleRate: number;
  enableLogs: boolean;
  sendDefaultPii: boolean;
}

const DEFAULT_TRACES_SAMPLE_RATE = 0.1;
const DEFAULT_REPLAYS_SESSION_SAMPLE_RATE = 0.05;
const DEFAULT_REPLAYS_ON_ERROR_SAMPLE_RATE = 1;

/** DOMException name raised when an in-flight request is cancelled via AbortSignal. */
const ABORT_ERROR_TYPE = "AbortError";
const UNHANDLED_REJECTION_MECHANISM = "onunhandledrejection";

/**
 * Errors raised by code that is not ours: a wallet extension's stream warning
 * (MetaMask), the Outlook link scanner's rejection, and Safari's `EmptyRanges`
 * with no frame of ours. None of them comes from the app's own code.
 * Real failures stay reported: a request timeout's AbortError and a stalled
 * route chunk are not listed.
 */
export const IGNORED_CLIENT_ERRORS: RegExp[] = [
  /ObjectMultiplex - orphaned data/,
  /Object Not Found Matching Id:\d+, MethodName:\w+/,
  /Can't find variable: EmptyRanges/,
];

/** Scripts injected by browser extensions; their errors are not the app's. */
export const DENIED_SCRIPT_URLS: RegExp[] = [/^(chrome|moz|safari|safari-web)-extension:\/\//];

let initialized = false;
let navigationStartMs = 0;

interface ReportedExceptionValue {
  type?: string;
  value?: string;
  mechanism?: { type?: string };
  stacktrace?: { frames?: unknown[] };
}

export interface ReportedErrorEvent {
  exception?: { values?: ReportedExceptionValue[] };
}

/**
 * Cancelling a request is deliberate, not a fault. Every abort site in this app
 * already handles its own fetch promise, but the SDK's fetch instrumentation
 * tees the response and leaves the clone's rejection ownerless, so the browser
 * reports it as an unhandled rejection with no app frame able to catch it.
 * Only that shape is dropped — an AbortError thrown and reported by app code
 * still arrives.
 *
 * The ownerless rejection reaches Sentry in two shapes, and both are this same
 * non-fault. Usually the DOMException survives, so `type` is `AbortError`. But
 * when the rejection value has already been coerced to a string by the time the
 * global handler sees it, the SDK synthesises a plain `Error` whose `value` is
 * the stringified DOMException ("AbortError: The user aborted a request.") and
 * attaches NO stacktrace, because there is no throw site to walk. That second
 * shape was the single largest issue in production (SOMIC-PROD-Y).
 *
 * The stacktrace check is what keeps this narrow: a real `Error` that merely
 * mentions an abort in its message carries frames, so it is never dropped here.
 */
export function isDeliberateAbortRejection(event: ReportedErrorEvent): boolean {
  const values = event.exception?.values;
  if (!values || values.length !== 1) return false;

  const value = values[0];
  const mechanismType = value?.mechanism?.type;
  // The SDK namespaces mechanism ids, so accept the bare id or its proper dotted suffix instead of exact equality.
  const isUnhandledRejection =
    mechanismType === UNHANDLED_REJECTION_MECHANISM ||
    mechanismType?.endsWith(`.${UNHANDLED_REJECTION_MECHANISM}`) === true;
  if (!isUnhandledRejection) return false;

  if (value?.type === ABORT_ERROR_TYPE) return true;

  // Stringified DOMException: a synthesised `Error` with no throw site of its own.
  const hasNoThrowSite = (value?.stacktrace?.frames?.length ?? 0) === 0;
  return value?.type === "Error" && hasNoThrowSite && value?.value?.startsWith(`${ABORT_ERROR_TYPE}:`) === true;
}

/** Returned from the walk when a `/qr#…` code sits in a value that cannot be overwritten. */
const UNMASKABLE = Symbol("unmaskable-qr-fragment");

/**
 * Backup for the boot-time stash in `qr-login-fragment.ts`: a `/qr#…` sign-in
 * code must never reach Sentry, so every URL-bearing string on an event or
 * breadcrumb is masked in place. Only a changed string is written back: events
 * also carry the SDK's own objects (a transaction reaches the transport buffer's
 * getter-only `$` through `sdkProcessingMetadata`), and assigning to those threw
 * and lost the event. A code that cannot be overwritten drops the whole value,
 * and so does a walk that throws: the SDK would report that throw as its own
 * event, which skips this filter and carries the scope's data unmasked.
 */
export function scrubQrFragmentsDeep<T>(value: T): T | null {
  try {
    if (typeof value === "string") return scrubSensitiveAuthUrl(value) as T;
    return maskInPlace(value, 0) === UNMASKABLE ? null : value;
  } catch {
    return null;
  }
}

function scrubSensitiveAuthUrl(value: string): string {
  return scrubEmailConfirmationToken(scrubQrFragment(value));
}

/** Masks codes inside `value` in place and says whether it changed anything, or that it could not. */
function maskInPlace(value: unknown, depth: number): boolean | typeof UNMASKABLE {
  if (depth > 6 || !value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(record)) {
    const current = record[key];
    if (typeof current === "string") {
      const masked = scrubSensitiveAuthUrl(current);
      if (masked === current) continue;
      try {
        record[key] = masked;
      } catch {
        return UNMASKABLE;
      }
      if (record[key] !== masked) return UNMASKABLE;
    } else {
      const result = maskInPlace(current, depth + 1);
      if (result === UNMASKABLE) return UNMASKABLE;
      if (!result) continue;
      // A getter that hands out a fresh copy still holds the code in its source.
      if (record[key] !== current) return UNMASKABLE;
    }
    changed = true;
  }
  return changed;
}

function envString(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function envBoolean(env: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = envString(env, key)?.toLowerCase();
  if (value === undefined) return fallback;
  return value === "1" || value === "true" || value === "yes";
}

function envSampleRate(env: Record<string, unknown>, key: string, fallback: number): number {
  const value = envString(env, key);
  if (value === undefined) return fallback;

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(1, Math.max(0, parsed));
}

export function resolveClientSentryConfig(env: Record<string, unknown>): ClientSentryConfig {
  const dsn = envString(env, "VITE_SENTRY_DSN") ?? "";
  const enabled = Boolean(dsn) && envBoolean(env, "VITE_SENTRY_ENABLED", true);

  return {
    enabled,
    dsn,
    environment: envString(env, "VITE_SENTRY_ENVIRONMENT") ?? envString(env, "MODE") ?? "development",
    release: envString(env, "VITE_SENTRY_RELEASE"),
    tracesSampleRate: envSampleRate(env, "VITE_SENTRY_TRACES_SAMPLE_RATE", DEFAULT_TRACES_SAMPLE_RATE),
    replaysSessionSampleRate: envSampleRate(
      env,
      "VITE_SENTRY_REPLAYS_SESSION_SAMPLE_RATE",
      DEFAULT_REPLAYS_SESSION_SAMPLE_RATE,
    ),
    replaysOnErrorSampleRate: envSampleRate(
      env,
      "VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE",
      DEFAULT_REPLAYS_ON_ERROR_SAMPLE_RATE,
    ),
    enableLogs: envBoolean(env, "VITE_SENTRY_ENABLE_LOGS", true),
    sendDefaultPii: envBoolean(env, "VITE_SENTRY_SEND_DEFAULT_PII", false),
  };
}

export function initSentry(config: ClientSentryConfig = resolveClientSentryConfig(import.meta.env)): void {
  if (initialized || !config.enabled) return;

  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    // Scope tags ride on every error, transaction and span, so each number splits by app.
    initialScope: { tags: { [APP_SURFACE_TAG]: currentAppSurface() } },
    tracesSampleRate: config.tracesSampleRate,
    tracePropagationTargets: [
      /^https:\/\/studio\.awesomic\.com\/api/,
      /^https:\/\/dev-studio\.awesomic\.com\/api/,
      /^https?:\/\/somic\.awe\/api/,
      /^https?:\/\/localhost:\d+\/api/,
      /^https?:\/\/127\.0\.0\.1:\d+\/api/,
    ],
    replaysSessionSampleRate: config.replaysSessionSampleRate,
    replaysOnErrorSampleRate: config.replaysOnErrorSampleRate,
    enableLogs: config.enableLogs,
    sendDefaultPii: config.sendDefaultPii,
    ignoreErrors: IGNORED_CLIENT_ERRORS,
    denyUrls: DENIED_SCRIPT_URLS,
    integrations: (defaultIntegrations) => [
      ...defaultIntegrations,
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        maskAllText: true,
        blockAllMedia: true,
        // Error replays buffer every session. A long chat is tens of thousands of nodes
        // that stream mutations and are re-serialized each minute, and its text is
        // masked anyway; blocked, it records as one box (`data-sentry-block` on the
        // transcript scroller). Embedded previews block the same way.
        block: ["iframe"],
      }),
      Sentry.captureConsoleIntegration({ levels: ["error", "warn"] }),
    ],
    beforeSend: (event, hint) => {
      if (isDeliberateAbortRejection(event)) return null;
      return shouldReportApiError(hint.originalException) === false ? null : scrubQrFragmentsDeep(event);
    },
    beforeSendTransaction: (event) => scrubQrFragmentsDeep(event),
    beforeBreadcrumb: (breadcrumb) => scrubQrFragmentsDeep(breadcrumb),
  });
  // A redirect continues the navigation it interrupted, so it keeps that start.
  Sentry.getClient()?.on("beforeStartNavigationSpan", (_options, navigation) => {
    if (!navigation?.isRedirect) navigationStartMs = performance.now();
  });
  initialized = true;
}

/**
 * Reports a React crash and returns the id of THAT report, or null.
 *
 * The id is `captureException`'s own synchronous return rather than a later
 * `lastEventId()` read: the SDK sets `lastEventId` inside the promise chain the
 * capture starts, so an immediate read returns a prior capture's id — and a
 * reference pointing at an unrelated Issue is worse than no reference.
 */
export function captureReactError(error: Error, info: ErrorInfo, tags: Record<string, string> = {}): string | null {
  if (!initialized) return null;

  try {
    return Sentry.withScope((scope) => {
      scope.setTag("surface", "react-error-boundary");
      // A caller's facts about this crash, e.g. `chunk_reload: did_not_land` (#5308).
      for (const [key, value] of Object.entries(tags)) scope.setTag(key, value);
      scope.setContext("react", {
        component_stack: info.componentStack,
      });
      return Sentry.captureException(error);
    });
  } catch {
    // Observability must never break the app fallback.
    return null;
  }
}

/**
 * Attach or clear the signed-in user on the browser client.
 *
 * Unlike the worker, a tab serves exactly one person at a time, so the ambient
 * scope is the correct place for this — there is no concurrent second identity
 * to leak into. Passing `null` on sign-out matters: a stale user would keep
 * attributing a shared or kiosk browser's later errors to whoever left.
 *
 * The id alone travels; `sendDefaultPii` stays false and the email never
 * enters the payload.
 */
export function setClientSentryUser(userId: string | null | undefined): void {
  if (!initialized) return;

  try {
    Sentry.setUser(userId ? { id: userId } : null);
  } catch {
    // Observability must never break the app.
  }
}

export function isClientSentryInitialized(): boolean {
  return initialized;
}

/**
 * When the latest page load or in-app navigation began, as `performance.now()`
 * ms: 0 for the page load, then each history change the SDK's router tracing
 * sees. Kept apart from the navigation span, which ends after a second of idle
 * (before a slow route chunk can mount) and carries no start when unsampled.
 */
export function lastNavigationStartMs(): number | null {
  return initialized ? navigationStartMs : null;
}

export type ClientSpanAttributes = Record<string, string | number | boolean>;

/**
 * Sends one finished measurement as its own Sentry transaction, so it is
 * queryable by `span.op` even after the page's navigation span has closed. It is
 * sampled like every other trace. Times are `performance.now()` milliseconds.
 */
export function recordClientSpan(op: string, startMs: number, endMs: number, attributes: ClientSpanAttributes): void {
  if (!initialized) return;

  try {
    const span = Sentry.startInactiveSpan({
      name: op,
      op,
      startTime: performance.timeOrigin + startMs,
      attributes,
      forceTransaction: true,
    });
    span.end(performance.timeOrigin + endMs);
  } catch {
    // Observability must never break the app.
  }
}
