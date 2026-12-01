import * as Sentry from "@sentry/react";
import { ApiError, request } from "@/api/client";
import { nativePlugin } from "@/lib/runtime-platform";
import { buildDirectSocialStartUrl, type SocialProviderId } from "@/lib/social-login-start";

const METHOD = "startWebAuth";
const EVENT = "webAuthResult";
const DEFAULT_EXCHANGE_TIMEOUT_MS = 10_000;
const DEFAULT_SESSION_TIMEOUT_MS = 5_000;

type NativeResult = { code: string; code_verifier: string } | { error: string };
type ListenerHandle = { remove: () => Promise<void> };
type NativeSocialPlugin = {
  startWebAuth: (options: { startUrl: string }) => Promise<{ started: true }>;
  addListener: (event: string, listener: (result: unknown) => void) => Promise<ListenerHandle>;
};
type NativeSocialFailureStage =
  | "exchange_5xx"
  | "exchange_transport"
  | "listener_setup"
  | "malformed_bridge_result"
  | "native_start"
  | "session_check_transport"
  | "session_missing";

export interface NativeSocialLoginTimeouts {
  exchangeMs: number;
  sessionMs: number;
}

let pendingAttempt: { resolve: () => void; reject: (reason: unknown) => void } | null = null;

function plugin(): NativeSocialPlugin | null {
  return nativePlugin("AwesomicShell", [METHOD]) as NativeSocialPlugin | null;
}

export function canStartNativeSocialLogin(): boolean {
  return plugin() !== null;
}

/** Report only a fixed stage label; bridge payloads and OAuth credentials never enter telemetry. */
export function reportNativeSocialLoginFailure(stage: NativeSocialFailureStage): void {
  Sentry.captureException(new Error(`Native social login failed at ${stage}`));
}

export function startNativeSocialLogin(provider: SocialProviderId, returnTo: string): Promise<void> {
  const shell = plugin();
  if (!shell) return Promise.reject(new Error("Native social login unavailable"));
  const path = buildDirectSocialStartUrl(provider, returnTo);
  return new Promise<void>((resolve, reject) => {
    pendingAttempt = { resolve, reject };
    void shell.startWebAuth({ startUrl: new URL(path, window.location.origin).toString() }).catch((error) => {
      if (pendingAttempt?.reject !== reject) return;
      pendingAttempt = null;
      reject(error);
    });
  });
}

function finishAttempt(): void {
  const attempt = pendingAttempt;
  pendingAttempt = null;
  attempt?.resolve();
}

function parseResult(value: unknown): NativeResult | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { code?: unknown; code_verifier?: unknown; error?: unknown };
  if (typeof result.error === "string") return { error: result.error };
  return typeof result.code === "string" && typeof result.code_verifier === "string"
    ? { code: result.code, code_verifier: result.code_verifier }
    : null;
}

async function hasSession(timeout: number): Promise<boolean> {
  try {
    const body = await request<{ user?: unknown }>("/auth/me", { timeout, retry: false });
    return Boolean(body?.user);
  } catch (error) {
    // Signed out answers 401: that is "no session", not a transport failure.
    if (error instanceof ApiError && error.status === 401) return false;
    throw error;
  }
}

function complete(returnTo: string): void {
  finishAttempt();
  window.location.assign(returnTo);
}

/** Register the login page's one native completion consumer. */
export async function listenForNativeSocialLogin(
  returnTo: string,
  onFailure: (reason: string) => void,
  timeouts: NativeSocialLoginTimeouts = {
    exchangeMs: DEFAULT_EXCHANGE_TIMEOUT_MS,
    sessionMs: DEFAULT_SESSION_TIMEOUT_MS,
  },
): Promise<() => Promise<void>> {
  const shell = plugin();
  if (!shell || typeof shell.addListener !== "function") return async () => undefined;
  const handle = await shell.addListener(EVENT, (value) => {
    void (async () => {
      const result = parseResult(value);
      if (!result) {
        reportNativeSocialLoginFailure("malformed_bridge_result");
        finishAttempt();
        return onFailure("provider_error");
      }
      if ("error" in result) {
        finishAttempt();
        if (result.error === "verify_access") window.location.assign("/verify-access");
        else onFailure(result.error);
        return;
      }

      let exchanged: Response;
      // AbortController + timer, not AbortSignal.timeout: the shell supports iOS 15, whose WebKit lacks it.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeouts.exchangeMs);
      try {
        exchanged = await fetch("/api/auth/native/exchange", {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(result),
          signal: abort.signal,
        });
        clearTimeout(timer);
      } catch {
        clearTimeout(timer);
        try {
          if (await hasSession(timeouts.sessionMs)) return complete(returnTo);
        } catch {
          // The fixed exchange stage below is the useful failure identity.
        }
        reportNativeSocialLoginFailure("exchange_transport");
        finishAttempt();
        return onFailure("provider_error");
      }

      if (exchanged.status !== 0 && exchanged.status !== 302) {
        if (exchanged.status >= 500) reportNativeSocialLoginFailure("exchange_5xx");
        finishAttempt();
        return onFailure("provider_error");
      }

      try {
        if (await hasSession(timeouts.sessionMs)) return complete(returnTo);
        reportNativeSocialLoginFailure("session_missing");
      } catch {
        reportNativeSocialLoginFailure("session_check_transport");
      }
      finishAttempt();
      onFailure("provider_error");
    })();
  });
  return async () => {
    finishAttempt();
    await handle.remove();
  };
}
