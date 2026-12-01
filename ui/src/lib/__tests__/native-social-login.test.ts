import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/react";
import { parseHTML } from "linkedom";
import { canStartNativeSocialLogin, listenForNativeSocialLogin, startNativeSocialLogin } from "../native-social-login";

type Listener = (value: unknown) => void;
const SHIMMED = ["window", "fetch", "localStorage", "location", "Capacitor", "__AWESOMIC_SHELL__"] as const;
let listener: Listener | undefined;
let removed = 0;
let assigned: string[];
let startWebAuth: ReturnType<typeof mock>;
let originalGlobals: Map<(typeof SHIMMED)[number], PropertyDescriptor | undefined>;

function restoreGlobals(): void {
  for (const [name, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
}

beforeEach(() => {
  originalGlobals = new Map(SHIMMED.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const { window } = parseHTML("<!doctype html><html></html>");
  assigned = [];
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { origin: "https://studio.test", assign: (value: string) => assigned.push(value) },
  });
  startWebAuth = mock(async () => ({ started: true as const }));
  Object.assign(window, {
    __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
    Capacitor: {
      Plugins: {
        AwesomicShell: {
          startWebAuth,
          addListener: async (_event: string, next: Listener) => {
            listener = next;
            return {
              remove: async () => {
                removed += 1;
              },
            };
          },
        },
      },
    },
  });
  Object.assign(globalThis, { window, localStorage: { getItem: () => null } });
  listener = undefined;
  removed = 0;
});

afterEach(() => {
  restoreGlobals();
  mock.restore();
});

describe("native social login bridge", () => {
  test("builds the direct same-origin start URL without a page-generated challenge", async () => {
    expect(canStartNativeSocialLogin()).toBe(true);
    const attempt = startNativeSocialLogin("google", "/recents");
    expect(startWebAuth).toHaveBeenCalledTimes(1);
    const startUrl = new URL((startWebAuth.mock.calls[0]?.[0] as { startUrl: string }).startUrl);
    expect(startUrl.toString()).toBe("https://studio.test/api/auth/google/start?return_to=%2Frecents");
    expect(startUrl.searchParams.has("code_challenge")).toBe(false);
    await listenForNativeSocialLogin("/recents", () => undefined);
    listener?.({ error: "cancelled" });
    await attempt;
  });

  test("keeps the attempt pending after the sheet starts and settles it on cancellation", async () => {
    await listenForNativeSocialLogin("/recents", () => undefined);
    let settled = false;
    const attempt = startNativeSocialLogin("google", "/recents").then(() => {
      settled = true;
    });
    await Bun.sleep(0);
    expect(startWebAuth).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    listener?.({ error: "cancelled" });
    await attempt;
    expect(settled).toBe(true);
  });

  test("rejects the attempt when the native sheet cannot start", async () => {
    startWebAuth.mockImplementationOnce(async () => {
      throw new Error("sheet unavailable");
    });
    await expect(startNativeSocialLogin("google", "/recents")).rejects.toThrow("sheet unavailable");
  });

  test("registers one listener, reports cancellation, and removes it", async () => {
    const capture = spyOn(Sentry, "captureException").mockImplementation(() => "event-id");
    const failures: string[] = [];
    const remove = await listenForNativeSocialLogin("/recents", (reason) => failures.push(reason));
    listener?.({ error: "cancelled" });
    await Bun.sleep(0);
    expect(failures).toEqual(["cancelled"]);
    expect(capture).not.toHaveBeenCalled();
    await remove();
    expect(removed).toBe(1);
  });

  test("reports a malformed bridge result with only its fixed stage", async () => {
    const capture = spyOn(Sentry, "captureException").mockImplementation(() => "event-id");
    const failures: string[] = [];
    await listenForNativeSocialLogin("/recents", (reason) => failures.push(reason));
    listener?.({ unexpected: "payload" });
    await Bun.sleep(0);
    expect(failures).toEqual(["provider_error"]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(String(capture.mock.calls[0]?.[0])).toBe("Error: Native social login failed at malformed_bridge_result");
    expect(String(capture.mock.calls[0]?.[0])).not.toContain("payload");
  });

  test("exchanges a completion, confirms the cookie session, then navigates", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push([String(input), init]);
      return String(input).endsWith("/auth/me")
        ? Response.json({ user: { id: "user-1" } })
        : new Response(null, { status: 302 });
    }) as typeof fetch;
    await listenForNativeSocialLogin("/recents", () => undefined);
    listener?.({ code: "code", code_verifier: "verifier" });
    await Bun.sleep(0);
    expect(calls[0]).toMatchObject([
      "/api/auth/native/exchange",
      { method: "POST", credentials: "same-origin", redirect: "manual" },
    ]);
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ code: "code", code_verifier: "verifier" });
    expect(calls[1]?.[0]).toBe("/api/auth/me");
    expect(assigned).toEqual(["/recents"]);
  });

  test("a missing session after exchange shows the generic failure and reports session_missing", async () => {
    const capture = spyOn(Sentry, "captureException").mockImplementation(() => "event-id");
    const failures: string[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request) =>
      String(input).endsWith("/auth/me") ? new Response(null, { status: 401 }) : new Response(null, { status: 302 }),
    ) as typeof fetch;
    await listenForNativeSocialLogin("/recents", (reason) => failures.push(reason));
    listener?.({ code: "code", code_verifier: "verifier" });
    await Bun.sleep(0);
    expect(failures).toEqual(["provider_error"]);
    expect(assigned).toEqual([]);
    expect(String(capture.mock.calls[0]?.[0])).toBe("Error: Native social login failed at session_missing");
  });

  test("a never-resolving exchange times out, checks the session once, and settles the attempt", async () => {
    const failures: string[] = [];
    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/auth/me")) return Promise.resolve(new Response(null, { status: 401 }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }) as typeof fetch;
    await listenForNativeSocialLogin("/recents", (reason) => failures.push(reason), {
      exchangeMs: 5,
      sessionMs: 5,
    });
    const attempt = startNativeSocialLogin("google", "/recents");
    listener?.({ code: "code", code_verifier: "verifier" });
    await attempt;
    expect(failures).toEqual(["provider_error"]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(assigned).toEqual([]);
  });

  test("verify_access uses the existing access verification page", async () => {
    await listenForNativeSocialLogin("/recents", () => undefined);
    listener?.({ error: "verify_access" });
    await Bun.sleep(0);
    expect(assigned).toEqual(["/verify-access"]);
  });

  test("check_email is an expected bridge result and is not reported", async () => {
    const capture = spyOn(Sentry, "captureException").mockImplementation(() => "event-id");
    const failures: string[] = [];
    await listenForNativeSocialLogin("/recents", (reason) => failures.push(reason));
    listener?.({ error: "check_email" });
    await Bun.sleep(0);
    expect(failures).toEqual(["check_email"]);
    expect(capture).not.toHaveBeenCalled();
  });
});
