/**
 * The step right after sign-up, while the account waits for its email confirmation: an envelope,
 * one heading, the address, and help folded until asked for — the same card for every address.
 *
 * The real page; the store's register answers "no session yet" (the confirmation email went out),
 * and the sign-up form is stubbed to submit fixed values and show the draft it was handed
 * (react-hook-form inputs are not driven by the linkedom harness; `AuthForms.test.tsx` covers the
 * real form refilling from a draft).
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { RegisterDraft } from "../../components/auth/AuthForms";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

let signUpAs = "alex@gmail.com";

const realForms = await import("../../components/auth/AuthForms");
mock.module("@/components/auth/AuthForms", () => ({
  ...realForms,
  RegisterForm: ({
    onSubmit,
    draft,
  }: {
    onSubmit: (v: { name: string; email: string; password: string; phone: string }) => void;
    draft?: RegisterDraft | null;
  }) => (
    <div>
      <output data-draft>{draft ? JSON.stringify(draft) : ""}</output>
      <button
        type="button"
        onClick={() => onSubmit({ name: "Alex", email: signUpAs, password: "a-long-password", phone: "" })}
      >
        Create account
      </button>
    </div>
  ),
}));

const admission = await import("../../lib/internal-admission");
const { useAuthStore } = await import("../../stores/auth-store");
const { LoginPage } = await import("../LoginPage");

const realRegister = useAuthStore.getState().register;
let root: Root | null = null;
// linkedom keeps no focus state, so remember the element the page last asked to focus.
let focused: Element | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  window.Element.prototype.focus = function (this: Element) {
    focused = this;
  };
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

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  focused = null;
  mock.restore();
  installStoragePolyfills();
  signUpAs = "alex@gmail.com";
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null, register: realRegister });
});

function LocationProbe() {
  const location = useLocation();
  return <output data-location>{location.pathname}</output>;
}

async function click(container: HTMLElement, label: string): Promise<void> {
  const target = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`no ${label} button`);
  await act(async () => {
    target.click();
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

/** Signs up from /signup; the server answers that the confirmation email went out. */
async function signUp(): Promise<HTMLElement> {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
  useAuthStore.setState({ register: async () => ({ autoLoggedIn: false }) });
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/signup"]}>
        <LoginPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  await click(container, "Create account");
  return container;
}

describe("after sign-up, waiting for the email confirmation", () => {
  test("one heading and the address, without the old success banner or a pull back to sign-in", async () => {
    const container = await signUp();

    expect(container.querySelector("h1")?.textContent).toBe("Check your email");
    expect(container.querySelector("h1 + p")?.textContent).toBe("We sent a sign-up link to alex@gmail.com.");
    expect(container.textContent).not.toContain("Account created");
    expect(container.textContent).not.toContain("Create your account");
    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Didn't get the email?"]);
  });

  for (const email of ["alex@gmail.com", "alex@acme.co"]) {
    test(`${email} gets the same card as every address: no links out, only the folded help`, async () => {
      signUpAs = email;
      const container = await signUp();

      expect(container.querySelector("h1 + p")?.textContent).toBe(`We sent a sign-up link to ${email}.`);
      expect(container.querySelectorAll("a[href]")).toHaveLength(0);
      expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Didn't get the email?"]);
    });
  }

  test("Didn't get the email? unfolds the spam hint and the way to a different address", async () => {
    const container = await signUp();
    expect(container.textContent).not.toContain("Check your spam folder");

    await click(container, "Didn't get the email?");

    expect(container.textContent).toContain("Check your spam folder, or use a different email.");
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["use a different email"]);
    // The button that opened the help is gone, so focus moves into the line that replaced it.
    expect(focused?.textContent).toBe("use a different email");
  });

  test("use a different email goes back to the sign-up form holding what was typed, minus the password", async () => {
    const container = await signUp();
    await click(container, "Didn't get the email?");
    await click(container, "use a different email");

    expect(container.querySelector("h1")?.textContent).toBe("Create your account");
    expect(container.querySelector("[data-location]")?.textContent).toBe("/signup");
    expect(JSON.parse(container.querySelector("[data-draft]")?.textContent ?? "null")).toEqual({
      name: "Alex",
      email: "alex@gmail.com",
      phone: "",
    });
  });
});
