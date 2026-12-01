import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { mobileAppHref } from "@/lib/download-apps";
import { STUDIO, SUPER } from "../../../test-utils/qr-hosts";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const qrApi = await import("../../../api/qr-login");
const admission = await import("../../../lib/internal-admission");
const fragment = await import("../../../lib/qr-login-fragment");
const { useAuthStore } = await import("../../../stores/auth-store");
const { QrApproveForm } = await import("../QrApproveForm");
const { QrLoginPage } = await import("../../../pages/QrLoginPage");
const { LoginPage } = await import("../../../pages/LoginPage");
const { QrOfferFlow } = await import("../../settings/QrOfferFlow");
const { QrScannedWithCamera } = await import("../QrScannedWithCamera");
const sessionsApi = await import("../../../api/account-sessions");
const { DevicesSection } = await import("../../settings/DevicesSection");
const { useNativeAccountSync } = await import("../../../hooks/use-native-account-sync");
const { useRenewingQrCode } = await import("../../../hooks/use-qr-login");
const { QrSignInPanel } = await import("../QrSignInPanel");
const { EnvironmentSwitcher } = await import("../EnvironmentSwitcher");
const { WebQrCameraScanner } = await import("../WebQrScanDialog");
const { loadQrDecoder } = await import("../../../lib/web-qr-camera");
const { environmentName } = await import("../../../lib/qr-login-code");

const CODE = "c".repeat(43);
let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  if (!Object.getOwnPropertyDescriptor(window, "location")?.value?.origin) {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: SUPER, pathname: "/qr", hash: "" },
    });
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // Radix Checkbox (the app's Terms tick) mirrors its state through the native `checked` setter.
  const inputProto = window.HTMLInputElement.prototype;
  if (!Object.getOwnPropertyDescriptor(inputProto, "checked")) {
    Object.defineProperty(inputProto, "checked", {
      configurable: true,
      get(this: Element) {
        return this.hasAttribute("checked");
      },
      set(this: Element, value: boolean) {
        if (value) this.setAttribute("checked", "");
        else this.removeAttribute("checked");
      },
    });
  }
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  fragment.clearQrFragment();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

async function flush() {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}: ${container.textContent}`);
  return found as HTMLButtonElement;
}

async function click(target: Element) {
  await act(async () => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await flush();
}

async function type(input: HTMLInputElement, value: string) {
  let proto = Object.getPrototypeOf(input);
  while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  await act(async () => {
    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("keyup", { bubbles: true }));
  });
}

describe("QrApproveForm", () => {
  test("one try: Approve waits for two digits, and a refused number reads as a wrong number", async () => {
    const submit = spyOn(qrApi, "submitQrApproval").mockResolvedValue("denied");
    const onDone = mock((_outcome: string) => {});
    const container = setupDom();
    await act(async () => root?.render(<QrApproveForm code="approve-code" onDone={onDone} />));

    expect(button(container, "Approve").disabled).toBe(true);
    const input = container.querySelector("input") as HTMLInputElement;
    expect(input.outerHTML.toLowerCase()).toContain(`inputmode="numeric"`);
    await type(input, "4x2");
    expect(button(container, "Approve").disabled).toBe(false);

    // linkedom has no implicit submission: submit the form the Approve button belongs to.
    const form = button(container, "Approve").closest("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("approve-code", "42");
    expect(onDone).toHaveBeenCalledWith("wrong-number");
  });

  test("Deny sends no number", async () => {
    const submit = spyOn(qrApi, "submitQrApproval").mockResolvedValue("denied");
    const onDone = mock((_outcome: string) => {});
    const container = setupDom();
    await act(async () => root?.render(<QrApproveForm code="approve-code" onDone={onDone} />));
    await click(button(container, "Deny"));
    expect(submit).toHaveBeenCalledWith("approve-code", null);
    expect(onDone).toHaveBeenCalledWith("denied");
  });
});

describe("QrLoginPage", () => {
  async function render(state?: unknown) {
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter initialEntries={[{ pathname: "/qr", state }]}>
          <QrLoginPage />
        </MemoryRouter>,
      ),
    );
    await flush();
    return container;
  }

  test("a login QR opened by the phone camera never approves; it offers the app and sign-up instead", async () => {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    fragment.stashQrFragmentFromLocation({ pathname: "/qr", hash: `#r.${CODE}` }, { state: null, replaceState() {} });
    const container = await render();
    expect(container.querySelector("h1")?.textContent).toBe("Use the Awesomic app");
    expect(container.textContent).toContain("Get the Awesomic app");
    expect(container.textContent).toContain("Open the app, tap your account, then Scan QR code.");
    expect(container.querySelector('a[href="/signup"]')?.textContent).toBe("Create account");
    expect(container.querySelector("input")).toBeNull();
  });

  test("names the account, then shows the number to type after Continue", async () => {
    const inspect = spyOn(qrApi, "inspectQrOffer").mockResolvedValue({ email: "ana@example.com", name: "Ana" });
    const claim = spyOn(qrApi, "claimQrOffer").mockResolvedValue({
      requestId: "r",
      pollSecret: "p",
      number: "37",
      expiresAt: Date.now() + 120_000,
    });
    const container = await render({ kind: "offer", code: CODE });

    expect(inspect).toHaveBeenCalledWith(CODE);
    expect(container.querySelector("h1")?.textContent).toBe("Sign in as Ana");
    expect(container.textContent).toContain(`ana@example.com on ${environmentName(SUPER)}`);

    await click(button(container, "Continue"));
    expect(claim).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-qr-number]")?.textContent).toBe("37");
    expect(container.textContent).toContain("Type this number on your other device.");
  });

  test("polls, then signs in through the same adoption a password sign-in uses", async () => {
    spyOn(qrApi, "inspectQrOffer").mockResolvedValue({ email: "ana@example.com", name: "Ana" });
    const ticket = { requestId: "r", pollSecret: "p", number: "37", expiresAt: Date.now() + 120_000 };
    spyOn(qrApi, "claimQrOffer").mockResolvedValue(ticket);
    const status = spyOn(qrApi, "getQrRequestStatus").mockResolvedValue({ status: "approved" });
    const response = { token: "t", user: { id: "u" } } as unknown as Awaited<
      ReturnType<typeof qrApi.completeQrRequest>
    >;
    const complete = spyOn(qrApi, "completeQrRequest").mockResolvedValue(response);
    const adopt = mock(async (_res: unknown) => {});
    useAuthStore.setState({ adoptLoginResponse: adopt });
    const container = await render({ kind: "offer", code: CODE });
    await click(button(container, "Continue"));

    // Coming back into view polls at once instead of waiting for the next 2 s tick.
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await flush();
    expect(status).toHaveBeenCalledWith(ticket);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(response);
  });

  test("warns before replacing a different signed-in account", async () => {
    spyOn(qrApi, "inspectQrOffer").mockResolvedValue({ email: "ana@example.com", name: "Ana" });
    useAuthStore.setState({
      user: {
        id: "u",
        email: "bob@example.com",
        name: "Bob",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    const container = await render({ kind: "offer", code: CODE });
    expect(container.textContent).toContain("You're signed in as bob@example.com here.");
  });

  test("an approved sign-in the account itself may not use says so, not a network error", async () => {
    spyOn(qrApi, "inspectQrOffer").mockResolvedValue({ email: "ana@example.com", name: "Ana" });
    spyOn(qrApi, "claimQrOffer").mockResolvedValue({
      requestId: "r",
      pollSecret: "p",
      number: "37",
      expiresAt: Date.now() + 120_000,
    });
    spyOn(qrApi, "getQrRequestStatus").mockResolvedValue({ status: "approved" });
    spyOn(qrApi, "completeQrRequest").mockRejectedValue(
      new (await import("../../../api/client")).ApiError({ status: 403 }),
    );
    const container = await render({ kind: "offer", code: CODE });
    await click(button(container, "Continue"));
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await flush();
    expect(container.querySelector("h1")?.textContent).toBe("This account can't sign in here");
  });

  test("an expired offer says so", async () => {
    spyOn(qrApi, "inspectQrOffer").mockRejectedValue(
      new (await import("../../../api/client")).ApiError({ status: 404 }),
    );
    const container = await render({ kind: "offer", code: CODE });
    expect(container.querySelector("h1")?.textContent).toBe("This code expired");
  });
});

describe("LoginPage QR options", () => {
  async function renderLogin(mode: "public" | "invite-only" | null) {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue(mode);
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter initialEntries={["/login"]}>
          <LoginPage />
        </MemoryRouter>,
      ),
    );
    return container;
  }

  test("hidden while the admission policy is loading", async () => {
    const container = await renderLogin(null);
    expect(container.textContent).not.toContain("Sign in with QR code");
  });

  test("in the app, Scan QR code sits under Sign in and is not gated by a Terms tick", async () => {
    const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("invite-only");
    const container = setupDom();
    w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    w().Capacitor = { Plugins: { AwesomicShell: { scanQRCode: async () => ({ value: "x" }) } } };
    try {
      await act(async () =>
        root?.render(
          <MemoryRouter initialEntries={["/login"]}>
            <LoginPage />
          </MemoryRouter>,
        ),
      );
      expect(button(container, "Scan QR code").disabled).toBe(false);
      expect(container.textContent).not.toContain("Sign in with QR code");
    } finally {
      delete w().__AWESOMIC_SHELL__;
      delete w().Capacitor;
    }
  });

  test("Sign in with QR code swaps the card to the QR, and Use email and password brings the form back", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    try {
      const container = await renderLogin("public");
      await act(async () => button(container, "Sign in with QR code").click());
      expect(container.querySelector("h1")?.textContent).toBe("Sign in with QR code");
      expect(container.querySelector('input[type="password"]')).toBeNull();
      await act(async () => button(container, "Use email and password").click());
      expect(container.querySelector('input[type="password"]')).not.toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("in the app, a signed-out sign-in page offers the way back to the other environment", async () => {
    const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("invite-only");
    const container = setupDom();
    const origin = window.location.origin;
    w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    w().Capacitor = {
      Plugins: {
        AwesomicShell: {
          switchHost: async () => undefined,
          getHosts: async () => ({
            current: origin,
            default: STUDIO,
            visited: [origin, STUDIO],
            accounts: [{ origin: STUDIO, email: "ana@example.com" }],
          }),
        },
      },
    };
    try {
      await act(async () =>
        root?.render(
          <MemoryRouter initialEntries={["/login"]}>
            <LoginPage />
          </MemoryRouter>,
        ),
      );
      await flush();
      const switcher = container.querySelector('[aria-label="Environment"]');
      expect(switcher?.textContent).toContain(environmentName(STUDIO));
      expect(switcher?.textContent).toContain("ana@example.com");
      // Only where the app is signed in elsewhere; the signed-out current host is not a row.
      expect(switcher?.textContent).not.toContain("You're here");
      expect(container.textContent).toContain("Other environments");
    } finally {
      delete w().__AWESOMIC_SHELL__;
      delete w().Capacitor;
    }
  });

  test("in the app on its default host, an environment only opened (never signed in) offers no switch", async () => {
    const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("invite-only");
    const container = setupDom();
    const origin = window.location.origin;
    w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    w().Capacitor = {
      Plugins: {
        AwesomicShell: {
          switchHost: async () => undefined,
          getHosts: async () => ({
            current: origin,
            default: origin,
            visited: [origin, STUDIO],
            accounts: [],
          }),
        },
      },
    };
    try {
      await act(async () =>
        root?.render(
          <MemoryRouter initialEntries={["/login"]}>
            <LoginPage />
          </MemoryRouter>,
        ),
      );
      await flush();
      expect(container.querySelector('[aria-label="Environment"]')).toBeNull();
    } finally {
      delete w().__AWESOMIC_SHELL__;
      delete w().Capacitor;
    }
  });

  test("the web page offers Sign in with QR code on every deployment, and no scanner", async () => {
    for (const mode of ["public", "invite-only"] as const) {
      const container = await renderLogin(mode);
      expect(container.textContent).toContain("Sign in with QR code");
      expect(container.textContent).not.toContain("Scan QR code");
      act(() => root?.unmount());
      root = null;
    }
  });
});

describe("QrOfferFlow (Settings › Show QR code)", () => {
  async function renderClaimed(status: Awaited<ReturnType<typeof qrApi.getQrOfferStatus>>) {
    spyOn(qrApi, "createQrOffer").mockResolvedValue({ offerId: "o", code: CODE, expiresAt: Date.now() + 120_000 });
    spyOn(qrApi, "getQrOfferStatus").mockResolvedValue(status);
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter>
          <QrOfferFlow
            onTitle={(title) => {
              container.dataset.heading = title.heading;
            }}
            onClose={() => {}}
          />
        </MemoryRouter>,
      ),
    );
    await flush();
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await flush();
    return container;
  }

  test("a claimed code with its one-time approve code asks for the device's number", async () => {
    const container = await renderClaimed({ status: "claimed", deviceLabel: "Safari · iOS", approveCode: "a" });
    expect(container.dataset.heading).toBe("Safari · iOS wants to sign in");
    expect(button(container, "Approve").disabled).toBe(true);
  });

  test("a claimed code this window never got the approve code for says so instead of renewing", async () => {
    const container = await renderClaimed({ status: "claimed", deviceLabel: "Safari · iOS" });
    expect(container.textContent).toContain("can be approved only in the window that got it first");
    expect(qrApi.createQrOffer).toHaveBeenCalledTimes(1);
  });
});

describe("QrScannedWithCamera", () => {
  async function render(navigatorValue: { userAgent: string }, mode: "public" | "invite-only") {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue(mode);
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter>
          <QrScannedWithCamera navigatorValue={navigatorValue} />
        </MemoryRouter>,
      ),
    );
    return container;
  }

  test("names the phone's own app and opens its store listing", async () => {
    const iphone = await render({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, "public");
    const iosLink = [...iphone.querySelectorAll("a")].find((a) => a.textContent?.includes("Get the iPhone app"));
    expect(iosLink?.getAttribute("href")).toBe(mobileAppHref("ios"));
    act(() => root?.unmount());
    root = null;
    const android = await render({ userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)" }, "public");
    const androidLink = [...android.querySelectorAll("a")].find((a) => a.textContent?.includes("Get the Android app"));
    expect(androidLink?.getAttribute("href")).toBe(mobileAppHref("android"));
  });

  test("an invite-only host (Super) offers no sign-up", async () => {
    const container = await render({ userAgent: "Mozilla/5.0 (iPhone)" }, "invite-only");
    expect(container.textContent).not.toContain("Create account");
  });
});

describe("DevicesSection (Settings › Account)", () => {
  const day = 86_400_000;
  async function render() {
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter>
          <DevicesSection />
        </MemoryRouter>,
      ),
    );
    await flush();
    return container;
  }

  test("lists where the account is signed in; this device has no Sign out, others do", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockResolvedValue([
      { id: "a", deviceLabel: "Chrome · macOS", createdAt: Date.now(), current: true },
      { id: "b", deviceLabel: "Awesomic app · iPhone", createdAt: Date.now() - day, current: false },
    ]);
    const container = await render();
    const rows = [...container.querySelectorAll("[data-session-row]")].map((row) => row.textContent);
    expect(rows[0]).toContain("Chrome · macOS");
    expect(rows[0]).toContain("This device");
    expect(rows[0]).not.toContain("Sign out");
    expect(rows[1]).toContain("Signed in yesterday");
    // One other device: a per-row Sign out is enough, no "all others".
    expect(container.textContent).not.toContain("Sign out all other devices");
  });

  test("signing a device out removes it from the list", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockResolvedValue([
      { id: "a", deviceLabel: "Chrome · macOS", createdAt: Date.now(), current: true },
      { id: "b", deviceLabel: null, createdAt: Date.now() - 40 * day, current: false },
      { id: "c", deviceLabel: "Safari · iPhone", createdAt: Date.now() - 2 * day, current: false },
    ]);
    const signOut = spyOn(sessionsApi, "signOutAccountSession").mockResolvedValue();
    const container = await render();
    expect(container.textContent).toContain("Unknown device");
    expect(container.textContent).toContain("Sign out all other devices");
    const row = [...container.querySelectorAll("[data-session-row]")].find((item) =>
      item.textContent?.includes("Safari · iPhone"),
    ) as HTMLElement;
    await click(button(row, "Sign out"));
    expect(signOut).toHaveBeenCalledWith("c");
    expect(container.textContent).not.toContain("Safari · iPhone");
  });

  test("a device already signed out elsewhere just leaves the list, with no error", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockResolvedValue([
      { id: "a", deviceLabel: "Chrome · macOS", createdAt: Date.now(), current: true },
      { id: "b", deviceLabel: "Safari · iPhone", createdAt: Date.now(), current: false },
    ]);
    const { ApiError } = await import("../../../api/client");
    spyOn(sessionsApi, "signOutAccountSession").mockRejectedValue(new ApiError({ status: 404 }));
    const { toast } = await import("sonner");
    const error = spyOn(toast, "error").mockImplementation(() => "id");
    const container = await render();
    const row = [...container.querySelectorAll("[data-session-row]")].find((item) =>
      item.textContent?.includes("Safari · iPhone"),
    ) as HTMLElement;
    await click(button(row, "Sign out"));
    expect(container.textContent).not.toContain("Safari · iPhone");
    expect(error).not.toHaveBeenCalled();
  });

  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  afterEach(() => {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
  });

  function withBrowserCamera(getUserMedia: () => Promise<unknown>) {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { ...globalThis.navigator, mediaDevices: { getUserMedia } },
    });
  }

  test("in a browser with a camera, the card offers Scan QR code", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockResolvedValue([
      { id: "a", deviceLabel: "Chrome · macOS", createdAt: Date.now(), current: true },
    ]);
    const container = setupDom();
    withBrowserCamera(() => Promise.reject(new Error("unused")));
    await act(async () =>
      root?.render(
        <MemoryRouter>
          <DevicesSection />
        </MemoryRouter>,
      ),
    );
    await flush();
    expect(button(container, "Scan QR code")).toBeTruthy();
  });

  test("the in-page scanner explains a refused camera, and Try again asks once more", async () => {
    const container = setupDom();
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const getUserMedia = mock(() => Promise.reject(denied));
    withBrowserCamera(getUserMedia);
    const onScanned = mock((_value: string) => {});
    await act(async () => root?.render(<WebQrCameraScanner onScanned={onScanned} onClose={() => {}} />));
    await flush();
    expect(container.textContent).toContain("Allow camera access for this site in your browser, then try again.");
    await click(button(container, "Try again"));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(onScanned).not.toHaveBeenCalled();
  });

  test("a camera that opened is turned off when the scan fails after it", async () => {
    // Load the decoder chunk up front so the scan's own steps settle within one flush.
    await loadQrDecoder();
    const container = setupDom();
    const stop = mock(() => {});
    // linkedom's <video> cannot play, so the scan fails right after the camera opens.
    withBrowserCamera(() => Promise.resolve({ getTracks: () => [{ stop }] }));
    await act(async () => root?.render(<WebQrCameraScanner onScanned={() => {}} onClose={() => {}} />));
    await flush();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Couldn't open the camera. Try again.");
  });

  test("a browser without a camera shows no Scan QR code", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockResolvedValue([
      { id: "a", deviceLabel: "Chrome · macOS", createdAt: Date.now(), current: true },
    ]);
    const container = await render();
    expect(container.textContent).toContain("Sign in another device");
    expect(container.textContent).not.toContain("Scan QR code");
  });

  test("a failed load offers Try again", async () => {
    spyOn(sessionsApi, "listAccountSessions").mockRejectedValue(new Error("offline"));
    const container = await render();
    expect(container.textContent).toContain("Couldn't load your devices.");
    expect(button(container, "Try again")).toBeTruthy();
  });
});

describe("useNativeAccountSync", () => {
  function Probe() {
    useNativeAccountSync();
    return null;
  }

  test("never reports an impersonated user's email to the app", async () => {
    const setAccount = mock(async (_options: unknown) => undefined);
    const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
    setupDom();
    w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    w().Capacitor = { Plugins: { AwesomicShell: { setAccount } } };
    useAuthStore.setState({
      isLoading: false,
      isImpersonating: true,
      user: {
        id: "u",
        email: "customer@client.com",
        name: "Customer",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    try {
      await act(async () => root?.render(<Probe />));
      await flush();
      expect(setAccount).not.toHaveBeenCalled();
    } finally {
      useAuthStore.setState({ isImpersonating: false });
      delete w().__AWESOMIC_SHELL__;
      delete w().Capacitor;
    }
  });

  test("reports the signed-in email once the session check settles, and null after sign-out", async () => {
    const setAccount = mock(async (_options: unknown) => undefined);
    const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
    setupDom();
    w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    w().Capacitor = { Plugins: { AwesomicShell: { setAccount } } };
    useAuthStore.setState({ user: null, isLoading: true });
    try {
      await act(async () => root?.render(<Probe />));
      await flush();
      expect(setAccount).not.toHaveBeenCalled();
      await act(async () => {
        useAuthStore.setState({
          isLoading: false,
          user: {
            id: "u",
            email: "ana@example.com",
            name: "Ana",
            role: "user",
            avatarUrl: null,
            teamId: null,
            teamName: null,
            teamRole: null,
          },
        });
      });
      await flush();
      await act(async () => {
        useAuthStore.setState({ user: null });
      });
      await flush();
      expect(setAccount.mock.calls).toEqual([[{ email: "ana@example.com" }], [{ email: null }]]);
    } finally {
      delete w().__AWESOMIC_SHELL__;
      delete w().Capacitor;
    }
  });
});

describe("QrSignInPanel confirms the account before any session exists", () => {
  const ticket = { requestId: "r", pollSecret: "p", number: "37", code: CODE, expiresAt: Date.now() + 120_000 };
  const response = { token: "issued", user: { id: "u", email: "ana@example.com", name: "Ana" } } as unknown as Awaited<
    ReturnType<typeof qrApi.completeQrRequest>
  >;

  async function renderApproved(account: { email: string; name: string } | undefined) {
    spyOn(qrApi, "createQrRequest").mockResolvedValue(ticket);
    spyOn(qrApi, "getQrRequestStatus").mockResolvedValue({ status: "approved", ...(account ? { account } : {}) });
    const complete = spyOn(qrApi, "completeQrRequest").mockResolvedValue(response);
    const adopt = mock(async (_res: unknown) => {});
    useAuthStore.setState({ adoptLoginResponse: adopt });
    const container = setupDom();
    await act(async () =>
      root?.render(
        <MemoryRouter>
          <QrSignInPanel />
        </MemoryRouter>,
      ),
    );
    await flush();
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await flush();
    return { container, adopt, complete };
  }

  test("names the approving account and completes only after Continue", async () => {
    const { container, adopt, complete } = await renderApproved({ email: "ana@example.com", name: "Ana" });
    expect(container.textContent).toContain("Sign in as");
    expect(container.textContent).toContain("Ana");
    expect(container.textContent).toContain("ana@example.com");
    // No session exists yet: a reload here leaves this browser signed out.
    expect(complete).not.toHaveBeenCalled();
    await click(button(container, "Continue"));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(response);
  });

  test("Not me never completes, so no session is ever issued", async () => {
    const { container, adopt, complete } = await renderApproved({ email: "eve@evil.com", name: "Eve" });
    await click(button(container, "Not me"));
    expect(complete).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not signed in.");
  });

  test("Continue after the approval expired says it took too long instead of quietly showing a new code", async () => {
    const { container, complete } = await renderApproved({ email: "ana@example.com", name: "Ana" });
    const { ApiError } = await import("../../../api/client");
    complete.mockRejectedValue(new ApiError({ status: 404 }));
    await click(button(container, "Continue"));
    expect(container.textContent).toContain("That took too long, so nothing was signed in.");
  });

  test("an approval that does not name the account is refused, not signed in", async () => {
    const { container, complete } = await renderApproved(undefined);
    expect(complete).not.toHaveBeenCalled();
    expect(container.textContent).toContain("couldn't finish signing in");
  });
});

describe("useRenewingQrCode", () => {
  function Probe({ create, onReady }: { create: () => Promise<string>; onReady: (api: unknown) => void }) {
    const api = useRenewingQrCode(create);
    onReady(api);
    return null;
  }

  async function mount(create: () => Promise<string>) {
    let api = {} as ReturnType<typeof useRenewingQrCode<string>>;
    setupDom();
    await act(async () => root?.render(<Probe create={create} onReady={(next) => (api = next as typeof api)} />));
    await flush();
    return () => api;
  }

  test("renews an expired code, then stops after 10 minutes and waits for New code", async () => {
    let calls = 0;
    const create = mock(async () => `code-${++calls}`);
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const api = await mount(create);
      expect(api().code).toBe("code-1");
      await act(async () => api().onExpired());
      await flush();
      expect(api().code).toBe("code-2");
      now += 11 * 60_000;
      await act(async () => api().onExpired());
      await flush();
      expect(api().exhausted).toBe(true);
      expect(create).toHaveBeenCalledTimes(2);
      await act(async () => api().restart());
      await flush();
      expect(api().code).toBe("code-3");
      expect(api().exhausted).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  test("too many codes reads as rate-limited, any other failure as an error", async () => {
    const { ApiError } = await import("../../../api/client");
    const limited = await mount(async () => {
      throw new ApiError({ status: 429 });
    });
    expect(limited().failure).toBe("rate-limited");
    act(() => root?.unmount());
    root = null;
    const broken = await mount(async () => {
      throw new Error("offline");
    });
    expect(broken().failure).toBe("error");
  });
});

describe("EnvironmentSwitcher", () => {
  const w = () => window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown };
  afterEach(() => {
    delete w().__AWESOMIC_SHELL__;
    delete w().Capacitor;
  });

  async function render(shell: Record<string, unknown> | null, othersOnly = false) {
    const container = setupDom();
    if (shell) {
      w().__AWESOMIC_SHELL__ = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
      w().Capacitor = { Plugins: { AwesomicShell: shell } };
    }
    await act(async () =>
      root?.render(<EnvironmentSwitcher title="Environments" othersOnly={othersOnly} currentEmail="ana@example.com" />),
    );
    await flush();
    return container;
  }

  const twoSignedIn = {
    current: SUPER,
    default: STUDIO,
    visited: [],
    accounts: [
      { origin: STUDIO, email: "ana@client.com" },
      { origin: SUPER, email: "ana@example.com" },
    ],
  };

  test("renders nothing on the web", async () => {
    const container = await render(null);
    expect(container.textContent).toBe("");
  });

  test("lists both environments, current checked, and switches on tap", async () => {
    const switchHost = mock(async (_options: unknown) => undefined);
    const container = await render({ getHosts: async () => twoSignedIn, switchHost });
    expect(container.textContent).toContain("Environments");
    expect(container.textContent).toContain("Signed in as ana@example.com");
    const row = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(environmentName(STUDIO)));
    await click(row as HTMLButtonElement);
    expect(switchHost).toHaveBeenCalledWith({ origin: STUDIO });
  });

  test("othersOnly hides the current environment, and a refused switch says so", async () => {
    const { toast } = await import("sonner");
    const error = spyOn(toast, "error").mockImplementation(() => "id");
    const container = await render(
      {
        getHosts: async () => twoSignedIn,
        switchHost: async () => {
          throw Object.assign(new Error("no"), { code: "NOT_ALLOWED" });
        },
      },
      true,
    );
    expect(container.textContent).not.toContain("Signed in as ana@example.com");
    const row = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(environmentName(STUDIO)));
    await click(row as HTMLButtonElement);
    expect(error).toHaveBeenCalledWith("Couldn't switch environment. Try again.");
  });
});
