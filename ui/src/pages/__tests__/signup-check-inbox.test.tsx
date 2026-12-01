import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const teamsApi = await import("../../api/teams");
const clientApi = await import("../../api/client");
const internalAdmission = await import("../../lib/internal-admission");
const { consumeAuthReturnTo } = await import("../../lib/auth-return-to");
const { useAuthStore } = await import("../../stores/auth-store");
const { JoinTeamPage } = await import("../JoinTeamPage");
const { InvitePage } = await import("../InvitePage");

let root: Root | null = null;
let win: ReturnType<typeof parseHTML>["window"];

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  localStorage.clear();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

async function render(path: string, route: string, page: React.ReactElement): Promise<HTMLElement> {
  ({ window: win } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>"));
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = win.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={route} element={page} />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

async function fill(container: HTMLElement, placeholder: string, value: string): Promise<void> {
  const input = container.querySelector(`input[placeholder="${placeholder}"]`) as HTMLInputElement | null;
  if (!input) throw new Error(`missing ${placeholder} input`);
  // Same as the other linkedom tests: React's change plugin needs focus and the native value setter.
  let proto = Object.getPrototypeOf(input);
  while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  await act(async () => {
    input.dispatchEvent(new win.Event("focusin", { bubbles: true }));
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    input.dispatchEvent(new win.Event("keyup", { bubbles: true }));
  });
}

async function signUp(container: HTMLElement, email: string): Promise<void> {
  const signUpTab = [...container.querySelectorAll("button")].find((button) => button.textContent === "Sign Up");
  if (signUpTab) await act(async () => signUpTab.dispatchEvent(new win.Event("click", { bubbles: true })));
  await fill(container, "Name", "New Person");
  await fill(container, "Email", email);
  await fill(container, "Password", "password-123");
  const form = container.querySelector("form");
  if (!form) throw new Error("missing sign-up form");
  await act(async () => {
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("signup that waits for email verification", () => {
  test("a team join link says the account was created and brings the person back to the link after verifying", async () => {
    spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue("public");
    spyOn(internalAdmission, "useBillingVisible").mockReturnValue(true);
    spyOn(teamsApi, "validateJoinCode").mockResolvedValue({ valid: true, teamName: "Design", memberCount: 3 });
    const register = mock(async () => ({ autoLoggedIn: false }));
    useAuthStore.setState({ register, user: null, isLoading: false } as never);

    const container = await render("/join/team-code", "/join/:joinCode", <JoinTeamPage />);
    await signUp(container, "new@example.com");

    expect(register).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Account created");
    expect(container.textContent).toContain("We sent a confirmation link to new@example.com");
    expect(container.textContent).toContain("finish joining Design");
    expect(container.textContent).not.toContain("Create Account");
    expect(consumeAuthReturnTo()).toBe("/join/team-code");
  });

  test("a personal invite says the account was created, and the verification link keeps the invite", async () => {
    spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue("public");
    spyOn(clientApi, "request").mockResolvedValue({
      valid: true,
      email: "invited@example.com",
      teamName: "Acme",
      inviterName: "Owner",
    });
    const register = mock(async () => ({ autoLoggedIn: false }));
    useAuthStore.setState({ register, user: null, isLoading: false } as never);

    const container = await render("/invite/synthetic-token", "/invite/:token", <InvitePage />);
    await signUp(container, "invited@example.com");

    expect((register.mock.calls[0] as unknown[])[3]).toEqual({ inviteToken: "synthetic-token" });
    expect(container.textContent).toContain("Account created");
    expect(container.textContent).toContain("We sent a confirmation link to invited@example.com");
    expect(container.textContent).toContain("finish joining Acme");
    // The verify link carries the invite and opens the app inside the team, so no return path is kept.
    expect(consumeAuthReturnTo()).toBeNull();
  });

  test("Go to Sign in leaves the message for the sign-in form", async () => {
    spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue("public");
    spyOn(internalAdmission, "useBillingVisible").mockReturnValue(true);
    spyOn(teamsApi, "validateJoinCode").mockResolvedValue({ valid: true, teamName: "Design", memberCount: 3 });
    useAuthStore.setState({
      register: mock(async () => ({ autoLoggedIn: false })),
      user: null,
      isLoading: false,
    } as never);

    const container = await render("/join/team-code", "/join/:joinCode", <JoinTeamPage />);
    await signUp(container, "new@example.com");
    const goToSignIn = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Go to Sign in",
    );
    if (!goToSignIn) throw new Error("missing Go to Sign in");
    await act(async () => goToSignIn.dispatchEvent(new win.Event("click", { bubbles: true })));

    expect(container.textContent).not.toContain("Account created");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Create Account");
  });
});
