import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LoginForm, RegisterForm } from "../AuthForms";

let root: Root | null = null;
// linkedom keeps no focus state, so remember the element a form last asked to focus.
let focused: Element | null = null;

function renderForm(form: ReactElement) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  window.Element.prototype.focus = function (this: Element) {
    focused = this;
  };
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  act(() => {
    root?.render(form);
  });
  return container as unknown as HTMLElement;
}

function renderLoginForm(onForgotPassword: () => void) {
  return renderForm(<LoginForm onSubmit={() => {}} onForgotPassword={onForgotPassword} />);
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  focused = null;
});

describe("LoginForm password controls", () => {
  test("shows example placeholders in both credential fields", () => {
    const container = renderLoginForm(() => {});

    expect(container.querySelector<HTMLInputElement>("#login-email")?.placeholder).toBe("name@company.com");
    expect(container.querySelector<HTMLInputElement>("#login-password")?.placeholder).toBe("Enter your password");
  });

  test("toggles password visibility and keeps the recovery action after the password input in tab order", () => {
    let forgotPasswordCalls = 0;
    const container = renderLoginForm(() => {
      forgotPasswordCalls += 1;
    });

    const password = container.querySelector<HTMLInputElement>("#login-password");
    const showPassword = container.querySelector<HTMLButtonElement>('button[aria-label="Show password"]');
    const forgotPassword = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Forgot password?"),
    );

    if (!password || !showPassword || !forgotPassword) throw new Error("missing login password controls");

    expect(password.type).toBe("password");
    expect(password.placeholder).toBe("Enter your password");
    expect(showPassword.getAttribute("aria-pressed")).toBe("false");

    act(() => showPassword.click());
    expect(password.type).toBe("text");
    expect(container.querySelector('button[aria-label="Hide password"]')?.getAttribute("aria-pressed")).toBe("true");

    act(() => showPassword.click());
    expect(password.type).toBe("password");
    expect(container.querySelector('button[aria-label="Show password"]')?.getAttribute("aria-pressed")).toBe("false");

    const focusables = [...container.querySelectorAll("input, button")];
    expect(focusables.indexOf(password)).toBeLessThan(focusables.indexOf(showPassword));
    expect(focusables.indexOf(showPassword)).toBeLessThan(focusables.indexOf(forgotPassword));
    expect(forgotPassword.type).toBe("button");

    act(() => forgotPassword.click());
    expect(forgotPasswordCalls).toBe(1);
  });
});

describe("RegisterForm draft", () => {
  const value = (container: HTMLElement, id: string) => container.querySelector<HTMLInputElement>(`#${id}`)?.value;

  test("starts empty without a draft, and takes no focus", async () => {
    const container = renderForm(<RegisterForm onSubmit={() => {}} />);

    for (const id of ["register-name", "register-email", "register-password", "register-phone"]) {
      expect(value(container, id)).toBe("");
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(focused).toBeNull();
  });

  test("comes back from 'use a different email' with everything typed except the password, focused on the email", async () => {
    const container = renderForm(
      <RegisterForm onSubmit={() => {}} draft={{ name: "Alex", email: "alex@gmial.com", phone: "+380 50 123 4567" }} />,
    );

    expect(value(container, "register-name")).toBe("Alex");
    expect(value(container, "register-email")).toBe("alex@gmial.com");
    expect(value(container, "register-phone")).toBe("+380 50 123 4567");
    expect(value(container, "register-password")).toBe("");
    // The form reaches its fields a tick after mounting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(focused?.id).toBe("register-email");
  });
});
