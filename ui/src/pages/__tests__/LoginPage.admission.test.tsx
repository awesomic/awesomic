import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const admission = await import("../../lib/internal-admission");
const { useAuthStore } = await import("../../stores/auth-store");
const { LOGIN_PATH, SIGNUP_PATH } = await import("../../lib/new-task-draft");
const { LoginPage } = await import("../LoginPage");
const { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } = await import("../../components/auth/terms-consent");

/** The anchor (or `null`) whose text is exactly `text`: legal links are the instance's own, if any. */
const linkNamed = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("a")].find((link) => link.textContent === text) ?? null;

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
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
  // Radix Checkbox inside a form mirrors its state into a hidden input through the
  // native `checked` setter, which linkedom's HTMLInputElement does not define.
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
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

function LocationProbe() {
  const location = useLocation();
  return <output data-location>{`${location.pathname}${location.search}`}</output>;
}

function currentLocation(container: HTMLElement): string | null | undefined {
  return container.querySelector("[data-location]")?.textContent;
}

async function renderLogin(mode: "public" | "invite-only", entry: string): Promise<HTMLElement> {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue(mode);
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <LoginPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

describe("LoginPage admission policy", () => {
  test("invite-only mode ignores a stale register deep link and renders login without signup or social controls", async () => {
    const container = await renderLogin("invite-only", "/login?mode=register");

    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(container.textContent).not.toContain("Create account");
    expect(container.textContent).not.toContain("Continue with");
  });

  test("public mode preserves the customer register deep link", async () => {
    const container = await renderLogin("public", "/login?mode=register");

    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(container.textContent).toContain("Already have an account?");
  });
  test("a register deep link opens signup once the customer policy arrives after a pending first render", async () => {
    const hook = spyOn(admission, "useInternalAdmissionMode").mockReturnValue(null);
    const container = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/login?mode=register"]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");

    hook.mockReturnValue("public");
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/login?mode=register"]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
  });
});

describe("LoginPage signup address", () => {
  async function clickButton(container: HTMLElement, label: string) {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
    if (!button) throw new Error(`missing button ${label}`);
    await act(async () => {
      button.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  test("/signup opens the signup form at its own address, query kept", async () => {
    const container = await renderLogin("public", "/signup?prompt=hi");

    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");
  });

  test("a legacy /login?mode=register link moves to /signup", async () => {
    const container = await renderLogin("public", "/login?mode=register&prompt=hi");

    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");
  });

  test("switching between Sign in and Create account keeps the address in step", async () => {
    const container = await renderLogin("public", "/signup?prompt=hi");

    await clickButton(container, "Sign in");
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(currentLocation(container)).toBe("/login?prompt=hi");

    await clickButton(container, "Create account");
    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");
  });

  test("/signup opens signup once a pending admission policy turns out public", async () => {
    const hook = spyOn(admission, "useInternalAdmissionMode").mockReturnValue(null);
    const container = setupDom();
    const tree = () => (
      <MemoryRouter initialEntries={["/signup?prompt=hi"]}>
        <LoginPage />
        <LocationProbe />
      </MemoryRouter>
    );
    await act(async () => {
      root?.render(tree());
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");

    hook.mockReturnValue("public");
    await act(async () => {
      root?.render(tree());
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");
  });

  test("with the app's real /login and /signup routes, switching keeps the address in step", async () => {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    const container = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={[`${SIGNUP_PATH}?prompt=hi`]}>
          <Routes>
            <Route path={LOGIN_PATH} element={<LoginPage />} />
            <Route path={SIGNUP_PATH} element={<LoginPage />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("h1")?.textContent).toBe("Create your account");

    await clickButton(container, "Sign in");
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(currentLocation(container)).toBe("/login?prompt=hi");

    await clickButton(container, "Create account");
    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(currentLocation(container)).toBe("/signup?prompt=hi");
  });

  test("an invite-only host sends /signup to sign-in", async () => {
    const container = await renderLogin("invite-only", "/signup");

    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(container.textContent).not.toContain("Create account");
    expect(currentLocation(container)).toBe("/login");
  });
});

describe("LoginPage in the iOS app", () => {
  const NATIVE_SHELL = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };

  afterEach(() => {
    // linkedom's window falls back to the global object, so the handshake may land on either.
    delete (globalThis as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
    if (typeof window !== "undefined") delete (window as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  });

  async function renderNative(entry: string): Promise<HTMLElement> {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    const container = setupDom();
    Object.assign(window, { __AWESOMIC_SHELL__: NATIVE_SHELL });
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={[entry]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    return container;
  }

  test("sign-in and sign-up offer only email and password, with no social notice", async () => {
    for (const entry of ["/login", "/login?mode=register", "/login?google=failed"]) {
      const container = await renderNative(entry);

      expect(container.querySelector('[data-testid^="social-login-"]')).toBeNull();
      expect(container.textContent).not.toContain("Continue with");
      expect(container.textContent).not.toContain("We couldn't sign you in");
      expect(container.querySelector('input[type="email"]')).not.toBeNull();
      act(() => root?.unmount());
      root = null;
    }
  });

  test("a signup offer link opens sign-up with no compute credit banner on any platform", async () => {
    for (const container of [
      await renderLogin("public", "/login?mode=register&offer=retired-offer"),
      await renderNative("/login?mode=register&offer=retired-offer"),
    ]) {
      expect(container.querySelector("h1")?.textContent).toBe("Create your account");
      expect(container.textContent).not.toContain("$69");
      expect(container.textContent).not.toContain("Stripe");
    }
  });

  const submitButton = (container: HTMLElement) =>
    container.querySelector('button[type="submit"]') as HTMLButtonElement;

  test("sign-up stays disabled until the Terms of Service box is ticked", async () => {
    const container = await renderNative("/login?mode=register");
    expect(submitButton(container).textContent).toBe("Create account");
    expect(container.textContent).toContain("I agree to the Terms of Service");
    const terms = linkNamed(container, "Terms of Service");
    expect(terms?.getAttribute("href") ?? null).toBe(TERMS_OF_SERVICE_URL);
    expect(terms?.getAttribute("target") ?? null).toBe(TERMS_OF_SERVICE_URL ? "_blank" : null);
    // The checkbox replaces the web's passive line; never both.
    expect(container.textContent).not.toContain("By creating an account");

    const checkbox = container.querySelector('[role="checkbox"]') as HTMLElement;
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(submitButton(container).disabled).toBe(true);

    await act(async () => {
      checkbox.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(submitButton(container).disabled).toBe(false);
  });

  test("sign-in in the app has no Terms box, only a line linking both documents", async () => {
    const container = await renderNative("/login");
    expect(submitButton(container).textContent).toBe("Sign in");
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(submitButton(container).disabled).toBe(false);
    // The line and its links follow the instance's legal documents (none on a bare self-hosted build).
    expect(
      container.textContent?.includes("By signing in, you agree to Awesomic's Terms of Service and Privacy Policy."),
    ).toBe(TERMS_OF_SERVICE_URL !== null || PRIVACY_POLICY_URL !== null);
    expect(linkNamed(container, "Terms of Service")?.getAttribute("href") ?? null).toBe(TERMS_OF_SERVICE_URL);
    expect(linkNamed(container, "Privacy Policy")?.getAttribute("href") ?? null).toBe(PRIVACY_POLICY_URL);
  });

  test("the website shows no Terms box and links Terms of Service and Privacy Policy under sign-up", async () => {
    const signIn = await renderLogin("public", "/login");
    expect(signIn.querySelector('[role="checkbox"]')).toBeNull();
    expect(submitButton(signIn).disabled).toBe(false);
    act(() => root?.unmount());
    root = null;

    const signUp = await renderLogin("public", "/login?mode=register");
    expect(signUp.querySelector('[role="checkbox"]')).toBeNull();
    expect(submitButton(signUp).disabled).toBe(false);
    // The notice and its links follow the instance's legal documents (none on a bare self-hosted build).
    expect(
      signUp.textContent?.includes(
        "By creating an account, you agree to Awesomic's Terms of Service and Privacy Policy.",
      ),
    ).toBe(TERMS_OF_SERVICE_URL !== null || PRIVACY_POLICY_URL !== null);
    expect(linkNamed(signUp, "Terms of Service")?.getAttribute("href") ?? null).toBe(TERMS_OF_SERVICE_URL);
    expect(linkNamed(signUp, "Privacy Policy")?.getAttribute("href") ?? null).toBe(PRIVACY_POLICY_URL);
  });

  test("a phone browser or an installed web app (iOS or Android) shows no Terms box", async () => {
    const phones = [
      { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", standalone: false },
      { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", standalone: true },
      { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/130.0 Mobile Safari/537.36", standalone: true },
    ];
    const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      for (const phone of phones) {
        for (const entry of ["/login", "/login?mode=register"]) {
          Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: { userAgent: phone.userAgent, standalone: phone.standalone },
          });
          const container = setupDom();
          Object.defineProperty(window, "matchMedia", {
            configurable: true,
            value: (query: string) => ({
              matches: query === "(pointer: coarse)" || (query === "(display-mode: standalone)" && phone.standalone),
            }),
          });
          spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
          await act(async () => {
            root?.render(
              <MemoryRouter initialEntries={[entry]}>
                <LoginPage />
              </MemoryRouter>,
            );
            await Promise.resolve();
          });
          expect(container.querySelector('[role="checkbox"]')).toBeNull();
          expect(submitButton(container).disabled).toBe(false);
          act(() => root?.unmount());
          root = null;
        }
      }
    } finally {
      if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    }
  });
});

describe("LoginPage in the desktop and iOS apps: a migrated client's way in", () => {
  // A client moved over from the Marketplace has no Studio password, and the apps run no
  // Marketplace sign-in, so sign-in tells them to set one through "Forgot password" first.
  const HINT = "Moved from the old Awesomic app? Set a password with Forgot password first.";
  const SHELL_GLOBALS = ["todesktop", "__AWESOMIC_SHELL__", "Capacitor"] as const;

  afterEach(() => {
    // linkedom's window falls back to the global object, so a shell global may land on either.
    for (const key of SHELL_GLOBALS) {
      delete (globalThis as Record<string, unknown>)[key];
      if (typeof window !== "undefined") delete (window as unknown as Record<string, unknown>)[key];
    }
  });

  async function renderIn(shell: "desktop" | "ios" | "browser", entry: string): Promise<HTMLElement> {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    const container = setupDom();
    if (shell === "desktop") Object.assign(window, { todesktop: {} });
    if (shell === "ios") {
      Object.assign(window, { __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] } });
    }
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={[entry]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return container;
  }

  async function click(button: Element | undefined) {
    if (!button) throw new Error("missing button");
    await act(async () => {
      button.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  function unmount() {
    act(() => root?.unmount());
    root = null;
  }

  test("sign-in in the desktop and iOS apps tells a migrated client to set a password first", async () => {
    for (const shell of ["desktop", "ios"] as const) {
      const container = await renderIn(shell, "/login");
      expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
      expect(container.textContent).toContain(HINT);
      unmount();
    }
  });

  test("the iOS shell hides social buttons until startWebAuth is present", async () => {
    spyOn(admission, "useDirectLoginProviders").mockReturnValue(["google"]);
    const container = await renderIn("ios", "/login");
    expect(container.querySelector('[data-testid="social-login-google"]')).toBeNull();
  });

  test("the iOS shell shows only configured providers when startWebAuth is present", async () => {
    spyOn(admission, "useDirectLoginProviders").mockReturnValue(["google"]);
    const container = setupDom();
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      Capacitor: {
        Plugins: {
          AwesomicShell: {
            startWebAuth: async () => ({ started: true }),
            addListener: async () => ({ remove: async () => undefined }),
          },
        },
      },
    });
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/login"]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="social-login-google"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="social-login-facebook"]')).toBeNull();
    expect(container.querySelector('[data-testid="social-login-linkedin"]')).toBeNull();
  });

  test("the iOS shell renders no divider when no direct provider is configured", async () => {
    spyOn(admission, "useDirectLoginProviders").mockReturnValue([]);
    const container = setupDom();
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      Capacitor: {
        Plugins: {
          AwesomicShell: {
            startWebAuth: async () => ({ started: true }),
            addListener: async () => ({ remove: async () => undefined }),
          },
        },
      },
    });
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/login"]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("or continue with");
  });

  test("a rejected native start shows the existing generic notice", async () => {
    spyOn(admission, "useDirectLoginProviders").mockReturnValue(["google"]);
    const container = setupDom();
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      Capacitor: {
        Plugins: {
          AwesomicShell: {
            startWebAuth: async () => Promise.reject(new Error("native failure")),
            addListener: async () => ({ remove: async () => undefined }),
          },
        },
      },
    });
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/login"]}>
          <LoginPage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    await click(container.querySelector('[data-testid="social-login-google"]') ?? undefined);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("We couldn't sign you in. Please try again.");
  });

  test("its Forgot password link opens the reset request, and the line goes with sign-in", async () => {
    const container = await renderIn("desktop", "/login");
    const hint = [...container.querySelectorAll("p")].find((p) => p.textContent === HINT);

    await click([...(hint?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Forgot password"));

    expect(container.querySelector("h1")?.textContent).toBe("Reset your password");
    expect(container.querySelector('input[type="email"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Moved from the old Awesomic app?");
  });

  test("the website's sign-in shows no such line", async () => {
    const container = await renderIn("browser", "/login");
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(container.textContent).not.toContain("Moved from the old Awesomic app?");
  });

  test("the app's sign-up, reset request and QR panel show no such line", async () => {
    for (const entry of ["/signup", "/login?mode=forgot"]) {
      const container = await renderIn("desktop", entry);
      expect(["Create your account", "Reset your password"]).toContain(container.querySelector("h1")?.textContent);
      expect(container.textContent).not.toContain("Moved from the old Awesomic app?");
      unmount();
    }

    const container = await renderIn("desktop", "/login");
    await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Sign in with QR code"));
    expect(container.querySelector("h1")?.textContent).toBe("Sign in with QR code");
    expect(container.textContent).not.toContain("Moved from the old Awesomic app?");
  });
});
