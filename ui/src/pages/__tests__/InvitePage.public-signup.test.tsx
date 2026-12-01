import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const clientApi = await import("../../api/client");
const admission = await import("../../lib/internal-admission");
const { useAuthStore } = await import("../../stores/auth-store");
const { InvitePage } = await import("../InvitePage");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

describe("InvitePage on customer Studio", () => {
  test("signs up through the normal account flow, not the private invite registration", async () => {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    spyOn(clientApi, "request").mockResolvedValue({
      valid: true,
      email: "invited@example.com",
      teamName: "Acme",
      inviterName: "Owner",
    });
    const inviteRegistration = spyOn(authApi, "registerFromInviteApi");
    const register = mock(async () => ({ autoLoggedIn: false }));
    useAuthStore.setState({ register } as never);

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
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    root = createRoot(container);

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

    expect(register).toHaveBeenCalledTimes(1);
    // The sign-up carries the invite, so verifying the address accepts it.
    expect((register.mock.calls[0] as unknown[])[3]).toEqual({ inviteToken: "synthetic-token" });
    expect(inviteRegistration).not.toHaveBeenCalled();
  });

  test("signing in from the invite passes it on, so a re-sent verify link keeps it", async () => {
    spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
    spyOn(clientApi, "request").mockResolvedValue({
      valid: true,
      email: "invited@example.com",
      teamName: "Acme",
      inviterName: "Owner",
    });
    const login = mock(async () => {});
    useAuthStore.setState({ login } as never);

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
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    root = createRoot(container);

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

    const form = container.querySelector("form");
    if (!form) throw new Error("missing sign-in form");
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(login).toHaveBeenCalledTimes(1);
    expect((login.mock.calls[0] as unknown[])[2]).toEqual({ inviteToken: "synthetic-token" });
  });
});
