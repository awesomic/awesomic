/**
 * Where a sign-up lands, and the OAuth return URL, once a visitor can start creating signed out.
 *
 * Sign-in and sign-up touch every account, so two promises are pinned on the real page and store:
 * with nothing stashed the social sign-in's return URL is exactly what it was before the stashes existed,
 * and an email sign-up that came from an invite or a `returnTo` link still ends on that page. Only
 * `fetch` is answered, and the register form is stubbed to submit fixed values (react-hook-form inputs
 * are not driven by the linkedom harness).
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { installStoragePolyfills, makeStorage } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const realForms = await import("../../components/auth/AuthForms");
mock.module("@/components/auth/AuthForms", () => ({
  ...realForms,
  RegisterForm: ({
    onSubmit,
  }: {
    onSubmit: (v: { name: string; email: string; password: string; phone: string }) => void;
  }) => (
    <button
      type="button"
      onClick={() => onSubmit({ name: "New Person", email: "new@person.test", password: "a long password", phone: "" })}
    >
      Create account
    </button>
  ),
}));

const admission = await import("../../lib/internal-admission");
const { useAuthStore } = await import("../../stores/auth-store");
const { peekPendingStartNonce, peekPendingStartPrompt, stashPendingStartPrompt, takePendingStartPrompt } = await import(
  "../../lib/signed-out-start"
);
const { EXPLORE_PATH } = await import("../../lib/new-task-path");
const { navigateAfterAuth } = await import("../../lib/resume-clone-intent");
const { STORAGE_KEYS } = await import("../../lib/storage-keys");
const { peekCloneIntent, stashCloneIntent } = await import("../../lib/trends-clone-intent");
const { LoginPage } = await import("../LoginPage");

const originalFetch = globalThis.fetch;
let root: Root | null = null;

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

/** Shows where the router ended up, so a test can read the landing page. */
function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}${location.search}`}</p>;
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
          <Route path="/signup" element={<LoginPage />} />
          <Route
            path="*"
            element={
              <>
                <p>landed</p>
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

function where(container: HTMLElement): string {
  return container.querySelector('[data-testid="where"]')?.textContent ?? "";
}

const SIGNED_UP_USER = {
  id: "user-1",
  email: "new@person.test",
  name: "New Person",
  role: "user",
  createdAt: "2026-11-16T10:00:00.000Z",
};

/** The register call answers "confirm your email": no session yet, the link opens in another tab. */
function answerRegisterNeedsConfirmation(): void {
  globalThis.fetch = mock(
    async () =>
      new Response(JSON.stringify({ message: "Check your email" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

async function createAccount(container: HTMLElement): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "Create account",
  );
  if (!button) throw new Error("no Create account button");
  await act(async () => {
    button.click();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  // The page must be showing "Check your email" before the session arrives, or the test would pass for the
  // wrong reason: a sign-in that never waited for a confirmation link.
  for (let i = 0; i < 20 && !container.textContent?.includes("sign-up link"); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(container.textContent).toContain("We sent a sign-up link to");
}

/** The session the confirmation link opened in the other tab reaches this one. */
async function sessionArrives(): Promise<void> {
  await act(async () => {
    useAuthStore.setState({ user: SIGNED_UP_USER as never, token: "t", isLoading: false });
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

function googleHref(container: HTMLElement): string {
  return container.querySelector('[data-testid="social-login-google"]')?.getAttribute("href") ?? "";
}

function returnToOf(href: string): string | null {
  const query = href.split("?")[1];
  if (!query) return null;
  const params = new URLSearchParams(query);
  return params.get("return_to") ?? params.get("returnTo");
}

describe("the social sign-in's return URL with nothing stashed", () => {
  test("a bare sign-in page returns to the studio root, as it did before", async () => {
    const container = await render("/login");
    expect(returnToOf(googleHref(container))).toBe("/");
  });

  test("a sign-in page opened from a guarded route returns to that route and nothing else", async () => {
    const container = await render("/login?returnTo=%2Fsettings%2Fbilling");
    expect(returnToOf(googleHref(container))).toBe("/settings/billing");
  });

  test("a prompt in the address is carried as it always was, with no resume marker or Remix", async () => {
    const container = await render("/signup?prompt=Landing%20page");
    const returnTo = returnToOf(googleHref(container)) ?? "";
    expect(returnTo).toContain("prompt=Landing%20page");
    expect(returnTo).not.toContain("resume=");
    expect(returnTo).not.toContain("copy=");
  });

  test("a stash from a visit that is gone does not move the return URL of a guarded route", async () => {
    stashPendingStartPrompt("Pitch deck");
    stashCloneIntent({ id: "item-1", title: "Landing" });
    const container = await render("/login?returnTo=%2Fsettings%2Fbilling");
    // The visitor asked for the billing page: the stashes give way to it.
    expect(returnToOf(googleHref(container))).toBe("/settings/billing");
  });
});

describe("an email sign-up that came from a page the visitor asked for", () => {
  test("a returnTo link still lands on that page, with a Remix and a prompt waiting in the stash", async () => {
    stashPendingStartPrompt("Pitch deck");
    stashCloneIntent({ id: "item-1", title: "Landing" });
    answerRegisterNeedsConfirmation();
    const container = await render("/signup?returnTo=%2Fsettings%2Fbilling");

    await createAccount(container);
    await sessionArrives();
    await settle();

    expect(where(container)).toBe("/settings/billing");
  });

  test("an invite link still lands on the invite", async () => {
    answerRegisterNeedsConfirmation();
    const container = await render("/signup?returnTo=%2Finvite%2Ftoken-123");

    await createAccount(container);
    await sessionArrives();
    await settle();

    expect(where(container)).toBe("/invite/token-123");
  });

  test("a plain sign-up still goes home and leaves the stashes to the tab that opened the link", async () => {
    stashPendingStartPrompt("Pitch deck");
    answerRegisterNeedsConfirmation();
    const container = await render("/signup");

    await createAccount(container);
    await sessionArrives();
    await settle();

    expect(where(container)).toBe("/");
    expect(peekPendingStartPrompt()).toBe("Pitch deck");
  });
});

/** The write another tab's sign-in makes: the browser delivers `storage` to every tab but the writer. */
async function anotherTabSignsIn(): Promise<void> {
  await act(async () => {
    const event = Object.assign(new window.Event("storage"), {
      key: STORAGE_KEYS.authToken,
      newValue: "from-verify-tab",
    });
    window.dispatchEvent(event);
  });
}

/** The tab the confirmation link opens: its own sessionStorage, the same localStorage as the tab it replaces. */
function openFreshTab(): void {
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = makeStorage();
}

describe("the confirmation link opens in a new tab", () => {
  test("a sign-in tab left on Sign in leaves the stashes to the tab that opened the link", async () => {
    stashPendingStartPrompt("Pitch deck");
    stashCloneIntent({ id: "item-1", title: "Landing" });
    const nonce = peekPendingStartNonce();
    answerRegisterNeedsConfirmation();
    // Tab A: signed up, then left "Check your email" through "use a different email" (or reloaded).
    const container = await render("/signup");
    await createAccount(container);
    const clickButton = async (label: string) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes(label),
      );
      if (!button) throw new Error(`no "${label}" button`);
      await act(async () => button.click());
    };
    await clickButton("Didn't get the email?");
    await clickButton("use a different email");
    expect(container.textContent).not.toContain("We sent a sign-up link to");

    // Tab B verifies the email and writes the session; tab A adopts it a moment before tab B resumes.
    await anotherTabSignsIn();
    await sessionArrives();
    await settle();

    expect(where(container)).toBe("/");
    expect(peekPendingStartPrompt()).toBe("Pitch deck");
    expect(peekCloneIntent()?.itemId).toBe("item-1");

    // Tab B: a fresh page with its own sessionStorage. The stash, kept in localStorage, is all it needs.
    openFreshTab();
    const navigated: string[] = [];
    // The sign-up form named this address, so the account that verified it is the person who made the stash.
    await navigateAfterAuth(((to: string) => navigated.push(to)) as never, "/", SIGNED_UP_USER.email);
    expect(navigated).toEqual([`/trends?copy=item-1&resume=${nonce}`]);
    expect(takePendingStartPrompt(nonce ?? "", SIGNED_UP_USER.email)).toBe("Pitch deck");
    // One shot: a second landing, in this tab or another, finds nothing.
    expect(takePendingStartPrompt(nonce ?? "", SIGNED_UP_USER.email)).toBeNull();
  });

  test("a different person signing in on this browser never receives the stash someone else left", async () => {
    stashPendingStartPrompt("Pitch deck");
    const nonce = peekPendingStartNonce();
    answerRegisterNeedsConfirmation();
    const container = await render("/signup");
    await createAccount(container);
    // Another visitor opens a fresh tab on the same browser and signs in with their own account.
    openFreshTab();
    expect(peekPendingStartPrompt()).toBeNull();
    const navigated: string[] = [];
    await navigateAfterAuth(((to: string) => navigated.push(to)) as never, "/", "someone.else@person.test");
    expect(navigated).toEqual(["/"]);
    expect(takePendingStartPrompt(nonce ?? "", "someone.else@person.test")).toBeNull();
    // The visitor's own sign-up is untouched: the same stash is still theirs.
    expect(takePendingStartPrompt(nonce ?? "", SIGNED_UP_USER.email)).toBe("Pitch deck");
  });

  test("a sign-in made in this tab still resumes here", async () => {
    stashPendingStartPrompt("Pitch deck");
    const nonce = peekPendingStartNonce();
    const container = await render("/login");

    // No storage event: this tab signed in itself.
    await sessionArrives();
    await settle();

    expect(where(container)).toBe(`${EXPLORE_PATH}?resume=${nonce}`);
  });
});
