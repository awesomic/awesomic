import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const teamsApi = await import("../../api/teams");
const clientApi = await import("../../api/client");
const internalAdmission = await import("../../lib/internal-admission");
const { useAuthStore } = await import("../../stores/auth-store");
const { JoinTeamPage } = await import("../JoinTeamPage");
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

async function renderJoin(mode: "public" | "invite-only" | null, signedIn = false): Promise<HTMLElement> {
  spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue(mode);
  spyOn(internalAdmission, "useBillingVisible").mockReturnValue(mode === "public");
  useAuthStore.setState({ user: signedIn ? ({ id: "member-1" } as never) : null, isLoading: false });
  spyOn(teamsApi, "validateJoinCode").mockResolvedValue({ valid: true, teamName: "Design", memberCount: 3 });
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/join/team-code"]}>
        <Routes>
          <Route path="/join/:joinCode" element={<JoinTeamPage />} />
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

describe("JoinTeamPage admission policy", () => {
  test("invite-only mode offers sign-in and personal-invite guidance without generic signup", async () => {
    const container = await renderJoin("invite-only");

    expect(container.textContent).toContain("Sign in to your existing account");
    expect(container.textContent).toContain("Ask your team owner for a personal invitation link.");
    expect(container.textContent).not.toContain("Sign Up");
    expect(container.textContent).not.toContain("Create Account");
  });

  test("public mode preserves account creation from a team join link", async () => {
    const container = await renderJoin("public");

    expect(container.textContent).toContain("Sign up to join Design");
    expect(container.textContent).toContain("Create Account");
    expect(container.querySelector('input[placeholder="Name"]')).not.toBeNull();
  });

  test("unknown admission mode fails closed to sign-in without flashing account creation", async () => {
    const container = await renderJoin(null);

    expect(container.textContent).toContain("Sign in to your existing account");
    expect(container.textContent).not.toContain("Sign Up");
    expect(container.textContent).not.toContain("Create Account");
  });

  test("invite-only mode does not offer join-code acceptance to an existing account", async () => {
    const container = await renderJoin("invite-only", true);

    expect(container.textContent).toContain("Personal invitation required");
    expect(container.textContent).toContain("Ask your team owner for a personal invitation link.");
    expect(container.textContent).not.toContain("Join Design");
  });

  test("public mode preserves join-code acceptance for an existing account", async () => {
    const container = await renderJoin("public", true);

    expect(container.textContent).toContain("You've been invited to join");
    expect(container.textContent).toContain("Join Design");
  });
});

describe("InvitePage inviter copy", () => {
  test("does not render an empty inviter line when an authenticated invite has no inviter name", async () => {
    spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue("invite-only");
    spyOn(internalAdmission, "useBillingVisible").mockReturnValue(false);
    useAuthStore.setState({ user: { id: "member-1" } as never, isLoading: false });
    spyOn(clientApi, "request").mockResolvedValue({
      valid: true,
      email: "member@example.test",
      teamName: "Design",
      inviterName: null,
    });
    const container = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/invite/personal-token"]}>
          <Routes>
            <Route path="/invite/:token" element={<InvitePage />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("You've been invited to join");
    expect(container.textContent).not.toContain("Invited by");
  });
});
