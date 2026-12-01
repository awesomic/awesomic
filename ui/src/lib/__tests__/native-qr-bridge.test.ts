import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { STUDIO, SUPER } from "../../test-utils/qr-hosts";
import {
  allowedHostOrigins,
  canScanQrCode,
  getNativeHosts,
  parseNativeHosts,
  scanNativeQrCode,
  setNativeAccount,
  switchNativeHost,
  takeNativePendingScan,
} from "../native-qr-bridge";
import { RELEASE_QR_ORIGINS } from "../qr-login-code";

type ShellWindow = Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
const originalWindow = (globalThis as Record<string, unknown>).window;

function installShell(methods: Record<string, unknown>): void {
  const w = window as ShellWindow;
  w.__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
  w.Capacitor = { Plugins: { AwesomicShell: methods } };
}

beforeEach(() => {
  const { window: testWindow } = parseHTML("<!doctype html><html></html>");
  Object.assign(globalThis, { window: testWindow });
});

afterEach(() => {
  Object.assign(globalThis, { window: originalWindow });
});

describe("native QR bridge", () => {
  test("fails closed on the web and on an older shell", async () => {
    expect(canScanQrCode()).toBe(false);
    expect(await scanNativeQrCode()).toEqual({ status: "unsupported" });
    installShell({ openIOSSettings: async () => undefined });
    expect(canScanQrCode()).toBe(false);
    expect(await getNativeHosts()).toBeNull();
    expect(await switchNativeHost({ origin: SUPER })).toBe(false);
    expect(await takeNativePendingScan()).toBeNull();
  });

  test("maps the scanner's answers", async () => {
    let next: () => Promise<unknown> = async () => ({ value: `${STUDIO}/qr#o.x` });
    installShell({ scanQRCode: () => next() });
    expect(await scanNativeQrCode()).toEqual({ status: "scanned", value: `${STUDIO}/qr#o.x` });
    next = async () => Promise.reject({ code: "CANCELLED" });
    expect(await scanNativeQrCode()).toEqual({ status: "cancelled" });
    next = async () => Promise.reject({ code: "UNAVAILABLE" });
    expect(await scanNativeQrCode()).toEqual({ status: "unavailable" });
    next = async () => ({});
    expect(await scanNativeQrCode()).toEqual({ status: "unavailable" });
  });

  test("validates the hosts answer", () => {
    expect(
      parseNativeHosts({
        current: SUPER,
        default: STUDIO,
        visited: [STUDIO, "javascript:alert(1)", 3],
        accounts: [
          { origin: STUDIO, email: "ana@example.com" },
          { origin: "javascript:alert(1)", email: "x@y" },
          { origin: SUPER, email: "no-at-sign" },
        ],
      }),
    ).toEqual({
      current: SUPER,
      default: STUDIO,
      visited: [STUDIO],
      accounts: [{ origin: STUDIO, email: "ana@example.com" }],
    });
    // A shell built before accounts existed answers without them: nobody is signed in elsewhere.
    expect(parseNativeHosts({ current: STUDIO, default: STUDIO, visited: [] })?.accounts).toEqual([]);
    expect(parseNativeHosts({ current: "x", default: STUDIO, visited: [] })).toBeNull();
  });

  test("reports the signed-in account to the shell, and is a no-op without the method", async () => {
    const setAccount = mock(async (_options: unknown) => undefined);
    installShell({ setAccount });
    await setNativeAccount("ana@example.com");
    await setNativeAccount(null);
    expect(setAccount.mock.calls).toEqual([[{ email: "ana@example.com" }], [{ email: null }]]);
    installShell({});
    await setNativeAccount("ana@example.com");
    expect(setAccount).toHaveBeenCalledTimes(2);
  });

  test("passes only a single-slash path and the pending scan to switchHost", async () => {
    const switchHost = mock(async (_options: unknown) => undefined);
    installShell({ switchHost });
    expect(await switchNativeHost({ origin: SUPER, path: "//evil.example" })).toBe(false);
    expect(await switchNativeHost({ origin: SUPER, path: "tasks/1" })).toBe(false);
    expect(switchHost).not.toHaveBeenCalled();
    expect(await switchNativeHost({ origin: SUPER, path: "/tasks/1" })).toBe(true);
    expect(await switchNativeHost({ origin: SUPER, pendingScan: "scan" })).toBe(true);
    expect(switchHost.mock.calls).toEqual([
      [{ origin: SUPER, path: "/tasks/1" }],
      [{ origin: SUPER, pendingScan: "scan" }],
    ]);
  });

  test("allowed origins add the shell's known hosts to the release hosts", async () => {
    const current = "https://here.example.test";
    expect(await allowedHostOrigins(current)).toEqual([...RELEASE_QR_ORIGINS, current]);
    installShell({
      getHosts: async () => ({
        current: "http://localhost:5173",
        default: "http://localhost:5173",
        visited: ["http://localhost:5174"],
      }),
    });
    expect(await allowedHostOrigins("http://localhost:5173")).toEqual([
      ...RELEASE_QR_ORIGINS,
      "http://localhost:5173",
      "http://localhost:5174",
    ]);
  });
});
