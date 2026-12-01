/**
 * Sign-in for an account a Marketplace sync claimed: it lands on "Verify your access" instead of a
 * failed login, whether the customer types their email or their old session just ended, and the
 * emailed link finishes it with security framing and a session.
 *
 * The real page, store and API layer; only `fetch` is answered here, and the two forms are stubbed
 * to submit fixed values (react-hook-form inputs are not driven by the linkedom harness).
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const realForms = await import("../../components/auth/AuthForms");
mock.module("@/components/auth/AuthForms", () => ({
  ...realForms,
  LoginForm: ({
    onSubmit,
    errorMessage,
  }: {
    onSubmit: (v: { email: string; password: string }) => void;
    errorMessage?: string | null;
  }) => (
    <div>
      {errorMessage ? <p role="alert">{errorMessage}</p> : null}
      <button type="button" onClick={() => onSubmit({ email: "owner@acme.test", password: "anything-at-all" })}>
        Sign in
      </button>
    </div>
  ),
  ResetForm: ({ onSubmit }: { onSubmit: (v: { password: string; confirmPassword: string }) => void }) => (
    <button type="button" onClick={() => onSubmit({ password: "a new password", confirmPassword: "a new password" })}>
      Update password
    </button>
  ),
}));

const admission = await import("../../lib/internal-admission");
const { readVerifyAccessEmail, rememberVerifyAccessEmail } = await import("../../lib/verify-access");
const { useAuthStore } = await import("../../stores/auth-store");
const { LoginPage } = await import("../LoginPage");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let calls: string[] = [];

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

/** Answers each worker path with a fixed status and body, and records the paths asked. */
function answer(routes: Record<string, { status: number; body: unknown }>): void {
  calls = [];
  globalThis.fetch = mock(async (url: string) => {
    const path =
      String(url)
        .replace(/^\/api/, "")
        .split("?")[0] ?? "";
    calls.push(path);
    const route = routes[path] ?? { status: 404, body: { message: "not found" } };
    return new Response(JSON.stringify(route.body), {
      status: route.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  globalThis.fetch = originalFetch;
  installStoragePolyfills();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

async function render(entry: string): Promise<HTMLElement> {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/verify-access" element={<p>verify-access-page</p>} />
          <Route path="*" element={<p>signed-in-home</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

async function click(container: HTMLElement, label: string): Promise<void> {
  const target = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`no ${label} button`);
  await act(async () => {
    target.click();
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

const CLAIMED = {
  status: 403,
  body: {
    error: "AccessVerificationRequiredError",
    code: "ACCESS_VERIFICATION_REQUIRED",
    message: "Verify your access to continue.",
  },
};

describe("signing in to a claimed account", () => {
  test("the claimed email goes to Verify your access, remembered for that page", async () => {
    answer({ "/auth/login": CLAIMED });
    const container = await render("/login");

    await click(container, "Sign in");

    expect(container.textContent).toContain("verify-access-page");
    expect(readVerifyAccessEmail()).toBe("owner@acme.test");
  });

  test("a wrong password keeps today's error on the sign-in form", async () => {
    answer({ "/auth/login": { status: 401, body: { code: "UNAUTHORIZED", message: "Invalid credentials" } } });
    const container = await render("/login");

    await click(container, "Sign in");

    expect(container.textContent).not.toContain("verify-access-page");
    expect(container.textContent).toContain("Invalid credentials");
    expect(readVerifyAccessEmail()).toBeNull();
  });
});

const LINK_SENT = {
  status: 403,
  body: {
    error: "StudioPasswordLinkSentError",
    code: "STUDIO_PASSWORD_LINK_SENT",
    message: "For your security, we sent a link to your email to confirm your access and set your Supernova password.",
  },
};

describe("a migrated client's password sign-in", () => {
  test("shows that the set-password link was emailed, instead of a failed sign-in", async () => {
    answer({ "/auth/login": LINK_SENT });
    const container = await render("/login");

    await click(container, "Sign in");

    expect(container.textContent).toContain("Check your inbox");
    expect(container.textContent).toContain("we sent a link to your email to confirm your access");
    expect(container.textContent).not.toContain("Invalid credentials");
    expect(container.textContent).not.toContain("verify-access-page");
    // The inbox screen, not the sign-in page: no sign-up or social extras under it.
    expect(container.textContent).not.toContain("New to Awesomic?");
  });

  test("Resend asks for the link again for the same email, without promising a new one", async () => {
    answer({
      "/auth/login": LINK_SENT,
      "/auth/password-reset/request": { status: 200, body: { message: "If that account exists…" } },
    });
    const container = await render("/login");
    await click(container, "Sign in");

    await click(container, "Resend link");

    expect(calls.filter((path) => path === "/auth/password-reset/request")).toHaveLength(1);
    // The server sends at most one email a minute, so the page promises no new email and can be asked again.
    expect(container.textContent).toContain("Requested. If nothing arrives in a minute, request it again.");
  });

  test("a local checkout without email shows the link to open", async () => {
    answer({
      "/auth/login": {
        status: 403,
        body: { ...LINK_SENT.body, reset_url: "http://localhost:5350/login?reset_token=t" },
      },
    });
    const container = await render("/login");
    await click(container, "Sign in");

    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Open reset link");
    expect(link?.getAttribute("href")).toBe("http://localhost:5350/login?reset_token=t");
  });
});

describe("a session that just ended", () => {
  test("a claimed account is sent to Verify your access without typing anything", async () => {
    rememberVerifyAccessEmail("owner@acme.test");
    answer({ "/auth/verify-access/status": { status: 200, body: { verify_access: true } } });

    const container = await render("/login?return_to=%2Fboard");
    await settle();

    expect(calls).toContain("/auth/verify-access/status");
    expect(container.textContent).toContain("verify-access-page");
  });

  test("any other ending stays on sign-in and forgets the address", async () => {
    rememberVerifyAccessEmail("someone@example.test");
    answer({ "/auth/verify-access/status": { status: 200, body: { verify_access: false } } });

    const container = await render("/login");
    await settle();

    expect(container.querySelector("h1")?.textContent).toBe("Welcome back");
    expect(readVerifyAccessEmail()).toBeNull();
  });
});

describe("the emailed set-password link", () => {
  test("is framed as the security step and signs the owner in", async () => {
    answer({
      "/auth/password-reset/confirm": {
        status: 200,
        body: {
          message: "Access verified",
          token: "session-token",
          user: { id: "u-1", email: "owner@acme.test", name: "Owner", role: "user" },
        },
      },
    });
    const container = await render("/login?reset_token=abc&purpose=verify_access");

    expect(container.querySelector("h1")?.textContent).toBe("Verify your access");
    expect(container.textContent).toContain("Set a new password to finish verifying your access.");

    await click(container, "Update password");
    await settle();

    expect(useAuthStore.getState().user?.email).toBe("owner@acme.test");
    expect(container.textContent).toContain("signed-in-home");
  });

  test("an invited teammate's link is framed as their first password", async () => {
    answer({ "/auth/password-reset/confirm": { status: 200, body: { message: "Password reset successfully" } } });
    const container = await render("/login?reset_token=abc&purpose=invite");

    expect(container.querySelector("h1")?.textContent).toBe("Set your password");
    expect(container.textContent).toContain("Choose a password to sign in to Awesomic.");
    await click(container, "Update password");

    expect(container.textContent).toContain("Password updated");
    expect(useAuthStore.getState().user).toBeNull();
  });

  test("an ordinary reset link keeps its copy and its sign-in-again ending", async () => {
    answer({ "/auth/password-reset/confirm": { status: 200, body: { message: "Password reset successfully" } } });
    const container = await render("/login?reset_token=abc");

    expect(container.querySelector("h1")?.textContent).toBe("Choose a new password");
    await click(container, "Update password");

    expect(container.textContent).toContain("Password updated");
    expect(useAuthStore.getState().user).toBeNull();
  });
});
