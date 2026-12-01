import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { toast } from "sonner";
import { create } from "zustand";
import { STUDIO, SUPER } from "../../test-utils/qr-hosts";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { routeScannedQrValue, routePendingNativeScan, resumeHeldQrApprovalOnStart, NOT_A_SIGN_IN_CODE_MESSAGE } =
  await import("../use-qr-scan");
const { holdQrApproval, takeHeldQrApproval } = await import("../../lib/qr-held-approval");
const { environmentName } = await import("../../lib/qr-login-code");

const CODE = "Z".repeat(43);
const originalWindow = (globalThis as Record<string, unknown>).window;
let switchHost: ReturnType<typeof mock>;

beforeEach(() => {
  switchHost = mock(async (_options: unknown) => undefined);
  Object.assign(globalThis, {
    window: {
      location: { origin: STUDIO },
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      // The shell knows the other environment (Super in Production is also a release host).
      Capacitor: {
        Plugins: {
          AwesomicShell: {
            switchHost,
            getHosts: async () => ({ current: STUDIO, default: STUDIO, visited: [SUPER], accounts: [] }),
          },
        },
      },
    },
  });
});

afterEach(() => {
  Object.assign(globalThis, { window: originalWindow });
  mock.restore();
});

describe("routeScannedQrValue", () => {
  test("same host: an offer opens the claim screen and a request the approve screen, code in router state only", async () => {
    const navigate = mock((_to: string, _options?: unknown) => {});
    await routeScannedQrValue(`${STUDIO}/qr#o.${CODE}`, navigate, true);
    await routeScannedQrValue(`${STUDIO}/qr#r.${CODE}`, navigate, true);
    expect(navigate.mock.calls).toEqual([
      ["/qr", { state: { kind: "offer", code: CODE } }],
      ["/qr/approve", { state: { code: CODE } }],
    ]);
  });

  test("another allowed host: the app switches there and carries the scan", async () => {
    const navigate = mock((_to: string) => {});
    const value = `${SUPER}/qr#r.${CODE}`;
    await routeScannedQrValue(value, navigate, true);
    expect(switchHost).toHaveBeenCalledWith({ origin: SUPER, pendingScan: value });
    expect(navigate).not.toHaveBeenCalled();
  });

  test("anything else is refused out loud", async () => {
    const error = spyOn(toast, "error").mockImplementation(() => "id");
    const navigate = mock((_to: string) => {});
    await routeScannedQrValue(`https://evil.example/qr#o.${CODE}`, navigate, true);
    expect(error).toHaveBeenLastCalledWith(NOT_A_SIGN_IN_CODE_MESSAGE);
    expect(navigate).not.toHaveBeenCalled();
    expect(switchHost).not.toHaveBeenCalled();
  });

  test("a signed-out device keeps the scanned request and approves it right after sign-in", async () => {
    // Other suites in the shared hooks lane replace sonner's toast with a stub that has no `info`.
    if (typeof toast.info !== "function") Object.assign(toast, { info: () => "id" });
    const info = spyOn(toast, "info").mockImplementation(() => "id");
    const navigate = mock((_to: string) => {});
    await routeScannedQrValue(`${STUDIO}/qr#r.${CODE}`, navigate, false);
    expect(info).toHaveBeenCalledWith(`Sign in to ${environmentName(STUDIO)} to approve the device you scanned`);
    expect(navigate.mock.calls).toEqual([["/login"]]);
    expect(takeHeldQrApproval()).toBe(CODE);
  });

  test("a newer scan replaces a code still waiting for sign-in, even when it switches environments", async () => {
    holdQrApproval("o".repeat(43));
    await routeScannedQrValue(
      `${SUPER}/qr#r.${CODE}`,
      mock(() => {}),
      false,
    );
    expect(switchHost).toHaveBeenCalledTimes(1);
    expect(takeHeldQrApproval()).toBeNull();
  });
});

describe("routePendingNativeScan", () => {
  test("a cold start waits for the session check before routing a carried-over request", async () => {
    const value = `${STUDIO}/qr#r.${CODE}`;
    const takePendingScan = mock(async () => ({ value }));
    Object.assign(
      (globalThis as { window: { Capacitor: { Plugins: { AwesomicShell: object } } } }).window.Capacitor.Plugins
        .AwesomicShell,
      {
        takePendingScan,
      },
    );
    const error = spyOn(toast, "error").mockImplementation(() => "id");
    error.mockClear();
    const navigate = mock((_to: string, _options?: unknown) => {});
    // A stand-in store: other suites in this process replace the real one with a module mock.
    const auth = create<{ user: { id: string } | null; isLoading: boolean }>(() => ({ user: null, isLoading: true }));

    const routed = routePendingNativeScan(navigate, auth as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(takePendingScan).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();

    auth.setState({ user: { id: "u1" }, isLoading: false });
    await routed;
    expect(navigate.mock.calls).toEqual([["/qr/approve", { state: { code: CODE } }]]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("resumeHeldQrApprovalOnStart", () => {
  test("after a social sign-in's full page load, the signed-in app opens the held approve screen", async () => {
    holdQrApproval(CODE);
    const navigate = mock((_to: string, _options?: unknown) => {});
    const auth = create<{ user: { id: string } | null; isLoading: boolean }>(() => ({ user: null, isLoading: true }));

    const resumed = resumeHeldQrApprovalOnStart(navigate, auth as never);
    auth.setState({ user: { id: "u1" }, isLoading: false });
    await resumed;

    expect(navigate.mock.calls).toEqual([["/qr/approve", { replace: true, state: { code: CODE } }]]);
    expect(takeHeldQrApproval()).toBeNull();
  });

  test("signed out at start, the hold waits for the sign-in that follows", async () => {
    holdQrApproval(CODE);
    const navigate = mock((_to: string, _options?: unknown) => {});
    const auth = create<{ user: { id: string } | null; isLoading: boolean }>(() => ({ user: null, isLoading: false }));
    await resumeHeldQrApprovalOnStart(navigate, auth as never);
    expect(navigate).not.toHaveBeenCalled();
    expect(takeHeldQrApproval()).toBe(CODE);
  });

  test("a social sign-in returning to a connect consent keeps the consent and drops the hold", async () => {
    Object.assign(globalThis, {
      window: {
        location: { origin: STUDIO, pathname: "/oauth/authorize", search: "?client_id=x" },
      },
    });
    holdQrApproval(CODE);
    const navigate = mock((_to: string, _options?: unknown) => {});
    const auth = create<{ user: { id: string } | null; isLoading: boolean }>(() => ({
      user: { id: "u1" },
      isLoading: false,
    }));
    await resumeHeldQrApprovalOnStart(navigate, auth as never);
    expect(navigate).not.toHaveBeenCalled();
    expect(takeHeldQrApproval()).toBeNull();
  });
});
