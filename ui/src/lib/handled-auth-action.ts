import * as Sentry from "@sentry/react";
import { shouldReportApiError } from "./sentry-api-error";

export type HandledAuthActionResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * True when consuming this auth failure would hide something we need to see.
 *
 * The store has already rendered the message, so the rejection itself is expected and
 * must not surface as an unhandled rejection. But consuming it also removes the only
 * path to `beforeSend`, so anything the severity policy would have reported has to be
 * captured here instead — a 5xx login, a schema mismatch, or a non-`ApiError` bug.
 */
export function shouldReportHandledAuthFailure(error: unknown): boolean {
  return shouldReportApiError(error) !== false;
}

/** Consume a store-recorded auth failure while preserving success-only follow-up work. */
export async function runHandledAuthAction<T>(action: () => Promise<T>): Promise<HandledAuthActionResult<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    if (shouldReportHandledAuthFailure(error)) Sentry.captureException(error);
    return { ok: false, error };
  }
}
