import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const admission = await import("../../lib/internal-admission");
const clientApi = await import("../../api/client");
const { useAuthStore } = await import("../../stores/auth-store");
const { InvitePage } = await import("../InvitePage");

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

function mockInviteOnlyRequests() {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue("invite-only");
  spyOn(clientApi, "request").mockResolvedValue({
    valid: true,
    email: "invited@example.com",
    teamName: "Internal",
    inviterName: "Owner",
  });
}

describe("InvitePage registration errors", () => {
  test("updates the invite guidance when switching between sign-in and sign-up", async () => {
    mockInviteOnlyRequests();
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/invite/synthetic-token"]}>
          <Routes>
            <Route path="/invite/:token" element={<InvitePage />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Sign in to join Internal");
    const signUpTab = [...container.querySelectorAll("button")].find((button) => button.textContent === "Sign Up");
    if (!signUpTab) throw new Error("missing sign-up tab");
    await act(async () => signUpTab.dispatchEvent(new window.Event("click", { bubbles: true })));

    expect(container.textContent).toContain("Sign up to join Internal");
    expect(container.textContent).toContain("Create Account");
    expect(container.textContent).not.toContain("Sign in to join Internal");
  });

  test("shows a token-bound registration refusal in the sign-up form", async () => {
    mockInviteOnlyRequests();
    spyOn(authApi, "registerFromInviteApi").mockRejectedValue(
      new Error("This invite was sent to a different email address"),
    );
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/invite/synthetic-token"]}>
          <Routes>
            <Route path="/invite/:token" element={<InvitePage />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const signUpTab = [...container.querySelectorAll("button")].find((button) => button.textContent === "Sign Up");
    if (!signUpTab) throw new Error("missing sign-up tab");
    await act(async () => signUpTab.dispatchEvent(new window.Event("click", { bubbles: true })));

    const form = container.querySelector("form");
    if (!form) throw new Error("missing sign-up form");
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This invite was sent to a different email address",
    );
  });
});
