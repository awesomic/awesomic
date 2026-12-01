/**
 * "Verify your access" as the claimed customer sees it: the masked address the link went to (only
 * when the server says a link is out), a resend that cannot be hammered and that says when it
 * failed, Google when sign-in offers it, and nothing to buy.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const admission = await import("../../lib/internal-admission");
const { rememberVerifyAccessEmail } = await import("../../lib/verify-access");
const { VerifyAccessPage } = await import("../VerifyAccessPage");

const NATIVE_SHELL = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
const originalFetch = globalThis.fetch;
let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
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

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  globalThis.fetch = originalFetch;
  installStoragePolyfills();
  delete (globalThis as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  if (typeof window !== "undefined") delete (window as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
});

/**
 * The worker as the page reads it: `linkSent` is what `/auth/verify-access/status` says about the
 * link, and `afterResend` what it says once a resend ran. Every call is recorded.
 */
function worker(opts: { linkSent: boolean | null; afterResend?: boolean | null }) {
  const calls: Array<{ url: string; body: unknown }> = [];
  let linkSent = opts.linkSent;
  globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
    const body = String(url).endsWith("/resend")
      ? { message: "If this email needs to verify its access, we sent a new link." }
      : { verify_access: linkSent !== null, link_sent: linkSent };
    if (String(url).endsWith("/resend") && opts.afterResend !== undefined) linkSent = opts.afterResend;
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return calls;
}

async function submit(container: HTMLElement): Promise<void> {
  await act(async () => {
    // linkedom does not turn a submit button's click into a form submit; dispatch it as the browser would.
    container
      .querySelector('[data-testid="verify-access"]')
      ?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

async function renderPage(opts: { email?: string; native?: boolean } = {}): Promise<HTMLElement> {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
  if (opts.email) rememberVerifyAccessEmail(opts.email);
  const container = setupDom();
  if (opts.native) Object.assign(window, { __AWESOMIC_SHELL__: NATIVE_SHELL });
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/verify-access"]}>
        <VerifyAccessPage />
      </MemoryRouter>,
    );
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
  return container;
}

function button(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(label));
}

describe("VerifyAccessPage", () => {
  test("says why, names the masked address the link went to, and offers resend and Google", async () => {
    const calls = worker({ linkSent: true });
    const container = await renderPage({ email: "subscriptions@acme.com" });

    expect(calls).toEqual([{ url: "/api/auth/verify-access/status", body: { email: "subscriptions@acme.com" } }]);
    expect(container.querySelector("h1")?.textContent).toBe("Verify your access");
    expect(container.textContent).toContain("For your security, we need to confirm it's you before you continue.");
    expect(container.textContent).toContain("We sent a link to s•••@acme.com to set a new password.");
    expect(container.textContent).not.toContain("subscriptions@acme.com");
    expect(button(container, "Resend link")).toBeDefined();
    expect(container.querySelector('[data-testid="verify-access-google"]')?.textContent).toContain(
      "Use Google instead",
    );
    expect(container.textContent).toContain("Back to sign in");
    // No checkout on this page, on any surface.
    expect(container.textContent?.toLowerCase()).not.toMatch(/plan|price|checkout|subscribe/);
  });

  test("when the claim's email failed, it says no link arrived and offers to send one", async () => {
    worker({ linkSent: false });
    const container = await renderPage({ email: "subscriptions@acme.com" });

    expect(container.textContent).toContain(
      "We couldn't email a link to s•••@acme.com yet. Send one now to set a new password.",
    );
    expect(container.textContent).not.toContain("We sent a link");
    expect(button(container, "Send link")?.disabled).toBe(false);
  });

  test("resend posts the remembered address once, then waits", async () => {
    const calls = worker({ linkSent: true, afterResend: true });
    const container = await renderPage({ email: "subscriptions@acme.com" });

    await submit(container);

    expect(calls.map((call) => call.url)).toEqual([
      "/api/auth/verify-access/status",
      "/api/auth/verify-access/resend",
      "/api/auth/verify-access/status",
    ]);
    expect(calls[1]?.body).toEqual({ email: "subscriptions@acme.com" });
    expect(container.textContent).toContain("we sent a new link");
    const sent = button(container, "Link sent");
    expect(sent?.disabled).toBe(true);
  });

  test("a resend whose email failed says so instead of claiming a link went out", async () => {
    worker({ linkSent: false, afterResend: false });
    const container = await renderPage({ email: "subscriptions@acme.com" });

    await submit(container);

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "We couldn't send the link. Try again in a minute.",
    );
    expect(container.textContent).not.toContain("we sent a new link");
    expect(button(container, "Try again in a minute")?.disabled).toBe(true);
  });

  test("the iOS app offers no Google button, like sign-in there", async () => {
    worker({ linkSent: true });
    const container = await renderPage({ email: "subscriptions@acme.com", native: true });

    expect(container.querySelector('[data-testid="verify-access-google"]')).toBeNull();
    expect(button(container, "Resend link")).toBeDefined();
  });

  test("without a remembered address it asks for one and promises nothing", async () => {
    const calls = worker({ linkSent: true });
    const container = await renderPage();

    expect(calls).toEqual([]);
    expect(container.textContent).toContain(
      "Enter the email you sign in with, and we'll send you a link to set a new password.",
    );
    expect(container.textContent).not.toContain("We sent a link");
    expect(container.querySelector("#verify-access-email")).not.toBeNull();
  });
});
