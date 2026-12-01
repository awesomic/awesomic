import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ApiError } from "../../api/client";
import { clearEmailConfirmationToken, stashEmailConfirmationTokenFromLocation } from "../../lib/email-confirm-token";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const authStore = await import("../../stores/auth-store");
const { ConfirmEmailPage } = await import("../ConfirmEmailPage");
let root: Root | null = null;

function setup(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "history", {
    configurable: true,
    value: { state: null, replaceState: () => undefined },
  });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  return container;
}

async function render(token: string): Promise<HTMLElement> {
  stashEmailConfirmationTokenFromLocation(
    { pathname: "/confirm-email", search: "", hash: `#token=${token}` },
    { state: null, replaceState: () => undefined },
  );
  const container = setup();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/confirm-email"]}>
        <Routes>
          <Route path="/confirm-email" element={<ConfirmEmailPage />} />
          <Route path="/projects" element={<p>Projects</p>} />
          <Route path="/verify-access" element={<p>Verify access</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  clearEmailConfirmationToken();
  mock.restore();
});

describe("ConfirmEmailPage", () => {
  test("adopts the issued session and follows redirect_to", async () => {
    const response = {
      redirectTo: "/projects",
      token: "session-token",
      user: {
        id: "u1",
        email: "ada@example.com",
        name: "Ada",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    };
    spyOn(authApi, "confirmEmailApi").mockResolvedValue(response);
    const adopt = spyOn(authStore.useAuthStore.getState(), "adoptLoginResponse").mockResolvedValue();
    const container = await render("success-token");
    expect(adopt).toHaveBeenCalledWith(response);
    expect(container.textContent).toContain("Projects");
  });

  test("explains that the link must open in the browser that started Facebook sign-in", async () => {
    spyOn(authApi, "confirmEmailApi").mockRejectedValue(
      new ApiError({ status: 409, body: { error: "other_browser" } }),
    );
    const container = await render("other-browser-token");
    expect(container.textContent).toContain(
      "Open this link in the browser where you started signing in with Facebook.",
    );
  });

  test("gives one recovery message for an expired or already-used link", async () => {
    spyOn(authApi, "confirmEmailApi").mockRejectedValue(new ApiError({ status: 410, body: { error: "expired" } }));
    const container = await render("expired-token");
    expect(container.textContent).toContain("This link has expired or was already used. Sign in with Facebook again.");
    expect(container.textContent).toContain("Back to Sign in");
  });

  test("uses the existing social-login notice copy for ladder refusals", async () => {
    for (const [code, sentence] of [
      [
        "link_password_required",
        "An account already exists for this email. Sign in with your password first, then link your social account.",
      ],
      [
        "email_not_linked",
        "An Awesomic 2.0 account already uses this email but isn't linked to your Marketplace account yet. Sign in the way you usually do, or contact your account manager.",
      ],
      ["account_disabled", "We couldn't sign you in. Please try again."],
      ["invite_required", "We couldn't sign you in. Please try again."],
    ] as const) {
      spyOn(authApi, "confirmEmailApi").mockRejectedValueOnce(new ApiError({ status: 409, body: { error: code } }));
      const container = await render(`${code}-token`);
      expect(container.textContent).toContain(sentence);
      if (root) act(() => root?.unmount());
      root = null;
    }
  });

  test("opens the existing access-verification page for a pending claim", async () => {
    spyOn(authApi, "confirmEmailApi").mockRejectedValue(
      new ApiError({ status: 409, body: { error: "verify_access" } }),
    );
    const container = await render("verify-access-token");
    expect(container.textContent).toContain("Verify access");
  });
});
