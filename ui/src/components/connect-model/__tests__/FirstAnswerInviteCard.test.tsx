import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const teamsApi = await import("../../../api/teams");
const onboardingApi = await import("../../../api/onboarding");
const copyToast = await import("../../shared/copy-toast");
const { useAuthStore } = await import("../../../stores/auth-store");
const { useAwesomicConnectionStore } = await import("../../../stores/awesomic-connection-store");
const { FirstAnswerInviteCard } = await import("../FirstAnswerInviteCard");

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(window, { location: { origin: "http://localhost:8100" } });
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

async function flush() {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

// React's onChange never fires for a text input under linkedom: call the handler React attached.
function setValue(input: HTMLInputElement, value: string) {
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  const props = (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey ?? ""];
  input.value = value;
  props?.onChange?.({ target: input, currentTarget: input });
}

function selfHosted(enabled: boolean) {
  useAwesomicConnectionStore.setState({
    connection: { enabled, status: "pending", canManage: true } as never,
  } as never);
}

function signInAdmin(onboarding: Record<string, unknown> = {}, id = "u-admin") {
  selfHosted(true);
  useAuthStore.setState({
    user: { id, role: "admin", teamId: "t1", name: "Owner", email: "owner@x.invalid", onboarding } as never,
    isImpersonating: false,
  } as never);
}

function buttonNamed(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === text || button.getAttribute("aria-label") === text,
  ) as HTMLButtonElement | undefined;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
  useAwesomicConnectionStore.setState({ connection: null } as never);
});

describe("FirstAnswerInviteCard", () => {
  test("an admin alone in the team sees it while the first answer builds, invites, and copies the personal link", async () => {
    signInAdmin();
    spyOn(teamsApi, "getTeamMembers").mockResolvedValue({ members: [{ id: "u-admin" }] } as never);
    const create = spyOn(teamsApi, "createInvite").mockResolvedValue({
      invite: { id: "i1", email: "anna@coffee.example", token: "tok/1", role: "member" },
    } as never);
    const flag = spyOn(onboardingApi, "updateOnboardingFlagApi").mockResolvedValue({ onboarding: {} } as never);
    const copy = spyOn(copyToast, "copyWithToast").mockResolvedValue("copied" as never);
    const container = setupDom();
    await act(async () => root?.render(<FirstAnswerInviteCard busy />));
    await flush();

    expect(container.textContent).toContain("While you wait: bring your team?");
    expect(container.textContent).toContain("Building your first answer");
    // A shared join code is refused on an invite-only Studio: the card never offers one.
    expect(container.textContent).not.toContain("Copy invite link");

    const input = container.querySelector('input[aria-label="Teammates\' emails"]') as HTMLInputElement;
    await act(async () => setValue(input, "anna@coffee.example"));
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(create).toHaveBeenCalledWith("anna@coffee.example", "member");
    expect(flag).toHaveBeenCalledWith("inviteTeam", "done");
    expect(container.textContent).toContain("Invited. They'll join this workspace.");
    await act(async () =>
      buttonNamed(container, "Copy their link")?.dispatchEvent(new window.Event("click", { bubbles: true })),
    );
    expect(copy).toHaveBeenCalledWith("http://localhost:8100/invite/tok%2F1", "Invite link copied");
  });

  test("never shows on Awesomic's cloud", async () => {
    signInAdmin({}, "u-cloud-admin");
    selfHosted(false);
    spyOn(teamsApi, "getTeamMembers").mockResolvedValue({ members: [{ id: "u-cloud-admin" }] } as never);
    const container = setupDom();
    await act(async () => root?.render(<FirstAnswerInviteCard busy />));
    await flush();
    expect(container.textContent).toBe("");
  });

  test("stays away once answered, for a teammate, and when the admin already has company", async () => {
    spyOn(onboardingApi, "updateOnboardingFlagApi").mockResolvedValue({ onboarding: {} } as never);
    const members = spyOn(teamsApi, "getTeamMembers").mockResolvedValue({
      members: [{ id: "u-admin" }, { id: "u-2" }],
    } as never);

    signInAdmin({ invite_team: { status: "skipped", at: "2026-12-01T00:00:00Z" }, inviteTeam: { status: "skipped" } });
    let container = setupDom();
    await act(async () => root?.render(<FirstAnswerInviteCard busy />));
    await flush();
    expect(container.textContent).toBe("");
    act(() => root?.unmount());

    useAuthStore.setState({ user: { id: "u-m", role: "member", teamId: "t1", onboarding: {} } as never } as never);
    container = setupDom();
    await act(async () => root?.render(<FirstAnswerInviteCard busy />));
    await flush();
    expect(container.textContent).toBe("");
    act(() => root?.unmount());

    // Another account: the team read is cached per account for the tab.
    signInAdmin({}, "u-admin-with-team");
    container = setupDom();
    await act(async () => root?.render(<FirstAnswerInviteCard busy />));
    await flush();
    expect(members).toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });
});
