import type { BrowserErrorCode } from "@/shared/browser-contract.ts";

/** A typed failure the host answers with `{code, message}` and the status below. */
export class HostError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostError";
  }
}

const STATUS: Record<BrowserErrorCode, number> = {
  browser_unavailable: 503,
  browser_not_started: 409,
  browser_capacity: 503,
  browser_tab_not_found: 404,
  browser_stale_ref: 409,
  browser_user_in_control: 409,
  browser_timeout: 504,
  browser_navigation_failed: 502,
  browser_action_failed: 422,
  browser_op_not_allowed: 400,
  browser_url_not_allowed: 400,
  browser_address_blocked: 403,
  browser_unauthorized: 401,
};

export function hostErrorStatus(code: BrowserErrorCode): number {
  return STATUS[code];
}

/** Chrome refused or did not answer one CDP command (`timed out` has code -1). */
export class CdpCommandError extends Error {
  constructor(
    readonly method: string,
    readonly cdpCode: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = "CdpCommandError";
  }
}

/**
 * The typed answer for a failed request, or null for an unexpected failure.
 * A CDP command that Chrome refused or never answered failed *this action* on a
 * running browser: `browser_action_failed`, which the worker never retries,
 * never `browser_unavailable`, which it may (a retried click would click twice).
 */
export function typedHostError(error: unknown): HostError | null {
  if (error instanceof HostError) return error;
  if (error instanceof CdpCommandError) return new HostError("browser_action_failed", "The browser could not do that.");
  return null;
}
