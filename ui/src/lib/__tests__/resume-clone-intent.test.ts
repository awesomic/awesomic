import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { NavigateFunction } from "react-router-dom";
// biome-ignore lint/style/noRestrictedImports: bun test resolves this unit test's helpers via relative paths.
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const session = new Map<string, string>();
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => {
      session.set(key, value);
    },
    removeItem: (key: string) => {
      session.delete(key);
    },
  },
});
let consumeReturn: string | null = null;
let shareReturn: string | null = null;
let cloneReads = 0;
const storageKeysModule = await import("../storage-keys");
mock.module("@/lib/storage-keys", () => storageKeysModule);
const cloneIntentModule = { ...(await import("../trends-clone-intent")) };
const shareReturnModule = { ...(await import("../share-return-intent")) };

mock.module("@/lib/trends-clone-intent", () => ({
  ...cloneIntentModule,
  consumeCloneIntent: () => {
    cloneReads += 1;
    const value = consumeReturn;
    consumeReturn = null;
    return value;
  },
}));
mock.module("../share-return-intent", () => ({
  ...shareReturnModule,
  consumeShareReturn: () => {
    const value = shareReturn;
    shareReturn = null;
    return value;
  },
}));
const { navigateAfterAuth } = await import("../resume-clone-intent");
const { consumePendingStartPrompt, peekPendingStartNonce, stashPendingStartPrompt } = await import(
  "../signed-out-start"
);
const { holdQrApproval, takeHeldQrApproval } = await import("../qr-held-approval");

afterAll(() => {
  mock.module("@/lib/trends-clone-intent", () => cloneIntentModule);
  mock.module("../share-return-intent", () => shareReturnModule);
});

function makeNavigate() {
  const calls: Array<[string, unknown]> = [];
  const fn = ((to: string, opts: unknown) => {
    calls.push([to, opts]);
  }) as unknown as NavigateFunction;
  return { fn, calls };
}

describe("navigateAfterAuth", () => {
  beforeEach(() => {
    installStoragePolyfills();
    session.clear();
    consumeReturn = null;
    shareReturn = null;
    cloneReads = 0;
  });

  test("with a stashed intent: opens the catalog with the project queued when the sign-up ended on the root", async () => {
    consumeReturn = "item-1";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/");

    expect(calls).toEqual([["/trends?copy=item-1", { replace: true }]]);
  });

  test("a stashed intent keeps the prompt the sign-up URL carried", async () => {
    consumeReturn = "item-1";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/explore?prompt=Landing%20page%20for%20my%20app");

    expect(calls).toEqual([["/trends?copy=item-1&prompt=Landing+page+for+my+app", { replace: true }]]);
  });

  test("a stashed intent never overrides a page the visitor was sent to sign in for", async () => {
    consumeReturn = "item-1";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/tasks/123");

    expect(calls).toEqual([["/tasks/123", { replace: true }]]);
  });

  test("a Start creating stash stays for the landing page when the sign-up ended on the bare root", async () => {
    stashPendingStartPrompt("Pitch deck for a seed round");
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/");

    expect(calls).toEqual([[`/explore?resume=${peekPendingStartNonce()}`, { replace: true }]]);
    expect(consumePendingStartPrompt()).toBe("Pitch deck for a seed round");
  });

  test("an address that already carries the prompt still marks the arrival so the stash does not linger", async () => {
    stashPendingStartPrompt("Hello");
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/explore?prompt=Hello");

    expect(calls).toEqual([[`/explore?prompt=Hello&resume=${peekPendingStartNonce()}`, { replace: true }]]);
  });

  test("a Remix and a waiting prompt arrive together, the marker telling the landing page to take the prompt", async () => {
    consumeReturn = "item-1";
    stashPendingStartPrompt("Make it greener");
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/");

    expect(calls).toEqual([[`/trends?copy=item-1&resume=${peekPendingStartNonce()}`, { replace: true }]]);
  });

  test("without a waiting prompt nothing is marked", async () => {
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/");

    expect(calls).toEqual([["/", { replace: true }]]);
  });

  test("a Start creating stash never overrides a destination the visitor asked for, and is dropped", async () => {
    stashPendingStartPrompt("Pitch deck for a seed round");
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/settings/billing");

    expect(calls).toEqual([["/settings/billing", { replace: true }]]);
    expect(consumePendingStartPrompt()).toBeNull();
  });

  test("a sign-in QR scanned while signed out opens its approve screen first, with the code in router state", async () => {
    holdQrApproval("held-code");
    shareReturn = "/share/abc";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/recents");

    expect(calls).toEqual([["/qr/approve", { replace: true, state: { code: "held-code" } }]]);
    // The share path it beat is gone, so a later sign-in cannot be pulled there.
    expect(shareReturn).toBeNull();
  });

  test("a connect consent in flight still wins over a held sign-in QR, and drops it", async () => {
    holdQrApproval("held-code");
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/oauth/authorize?client_id=x");

    expect(calls[0]?.[0]).toBe("/oauth/authorize?client_id=x");
    expect(takeHeldQrApproval()).toBeNull();
  });

  test("with no intent: navigates to the fallback destination", async () => {
    consumeReturn = null;
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/recents");

    expect(calls).toEqual([["/recents", { replace: true }]]);
  });

  test("with a stashed share path: returns there instead of the fallback", async () => {
    shareReturn = "/trends?category=dashboard";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/recents");

    expect(calls).toEqual([["/trends?category=dashboard", { replace: true }]]);
  });

  test("share path wins over a clone intent and discards it, so a later auth cannot resume it", async () => {
    shareReturn = "/trends";
    consumeReturn = "item-1";
    const first = makeNavigate();

    await navigateAfterAuth(first.fn, "/recents");

    expect(first.calls).toEqual([["/trends", { replace: true }]]);
    // The losing intent must be read and dropped here. Left unread it survives
    // its TTL and hijacks the next auth event — VerifyEmailPage calls this
    // again after email verification.
    expect(cloneReads).toBe(1);

    const second = makeNavigate();
    await navigateAfterAuth(second.fn, "/recents");

    expect(second.calls).toEqual([["/recents", { replace: true }]]);
  });

  test("a consent return path wins over stale share and clone intents", async () => {
    shareReturn = "/trends?stale=share";
    consumeReturn = "stale-clone";
    const { fn, calls } = makeNavigate();

    await navigateAfterAuth(fn, "/oauth/authorize?client_id=client-1");

    expect(calls).toEqual([["/oauth/authorize?client_id=client-1", { replace: true }]]);
    expect(cloneReads).toBe(1);
  });
});
