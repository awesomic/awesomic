import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, type NavigateFunction, useLocation, useNavigate } from "react-router-dom";
import { installInputCheckedPolyfill } from "../../../test-utils/input-checked-polyfill";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { ACCOUNT_SETTINGS_ROOT_TITLE } from "../account-settings-step";

installStoragePolyfills();

const { useAuthStore } = await import("../../../stores/auth-store");
const { AccountSettingsPanel } = await import("../AccountSettingsPanel");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const visibilityRequests: boolean[] = [];
const nameRequests: string[] = [];
let rejectVisibilityRequest = false;

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(_input);
  if ((init?.method ?? "GET") === "GET" && url.endsWith("/memory")) {
    return new Response(
      JSON.stringify({
        items: [],
        rendered_bytes: 0,
        rendered_limit_bytes: 40000,
        admission_tokens: 0,
        admission_limit_tokens: 20000,
        admission_token_limit: 20000,
        token_estimator: "utf8_bytes_div_2_v1",
        revision: 0,
      }),
      {
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  if ((init?.method ?? "GET") === "GET" && url.endsWith("/user-blocks")) {
    return new Response(JSON.stringify({ blocks: [] }), { headers: { "Content-Type": "application/json" } });
  }
  if ((init?.method ?? "GET") === "GET" && url.endsWith("/me/ai-training")) {
    return new Response(JSON.stringify({ training_allowed: true, updated_at: null }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  if (typeof body.name === "string") {
    nameRequests.push(body.name);
    return new Response(
      JSON.stringify({
        user: { id: "user-1", email: "designer@example.com", name: body.name, avatar_url: null, role: "user" },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }
  if (typeof body.profile_public === "boolean") {
    visibilityRequests.push(body.profile_public);
    if (rejectVisibilityRequest) {
      return new Response(JSON.stringify({ message: "save failed" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        user: {
          id: "user-1",
          email: "designer@example.com",
          name: "Studio Designer",
          avatar_url: null,
          role: "user",
          team_id: "team-1",
          team_name: "Test Team",
          team_role: "member",
          profile_public: body.profile_public,
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }
  throw new Error(`unexpected request: ${JSON.stringify(body)}`);
}) as unknown as typeof fetch;

/** Polls until `ready()` holds, so a test waits on the state it needs rather than a fixed sleep. */
async function waitFor(ready: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the panel");
    // Each tick runs inside act so React commits what the awaited work scheduled.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

/** Types the way React's value-change polyfill listens under linkedom (no `oninput` on its document). */
async function typeInto(input: HTMLInputElement, value: string) {
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  // A browser reads a missing type as "text"; linkedom reads it as none, and React then skips the field.
  if (!input.getAttribute("type")) input.setAttribute("type", "text");
  await act(async () => {
    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    let proto = Object.getPrototypeOf(input);
    while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("keyup", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLFormElement: window.HTMLFormElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
    navigator: {
      ...window.navigator,
      clipboard: { writeText: () => Promise.resolve() },
    },
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  installInputCheckedPolyfill(window);
  window.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  useAuthStore.setState({ user: null, token: null, isLoading: false, isImpersonating: false, impersonator: null });
  visibilityRequests.length = 0;
  nameRequests.length = 0;
  rejectVisibilityRequest = false;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("AccountSettingsPanel", () => {
  test("renders profile fields and the account deletion entry", async () => {
    useAuthStore.setState({
      user: {
        id: "user-1",
        email: "designer@example.com",
        name: "Studio Designer",
        avatarUrl: null,
        role: "user",
        teamId: "team-1",
        teamName: "Test Team",
        teamRole: "member",
        profilePublic: true,
      },
      token: "token",
      isLoading: false,
    });
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AccountSettingsPanel />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Upload photo");
    expect(container.textContent).toContain("Nickname");
    expect(container.querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe("Studio Designer");
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-label")).toBe("Make my profile public");
    expect(container.textContent).toContain("Copy profile link");
    expect(container.textContent).toContain("View profile");
    expect(container.textContent).toContain("Memory");
    // The memory entry point stays in the account pane; the actions themselves live behind Manage.
    expect(container.textContent).toContain("Manage");
    expect(container.textContent).toContain("Delete account");
    expect(container.textContent).toContain("Removes your personal Awesomic data");
    // Blocking is an iOS app feature, so the web account page has no blocked list.
    expect(container.textContent).not.toContain("Blocked creators");
  });

  test("the iOS app lists blocked creators in account settings", async () => {
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", role: "user" } as never,
      token: "token",
      isLoading: false,
    });
    const container = setupDom();
    const handshake = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };
    Object.assign(window, { __AWESOMIC_SHELL__: handshake });
    try {
      await act(async () => {
        root?.render(
          <MemoryRouter>
            <AccountSettingsPanel />
          </MemoryRouter>,
        );
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Blocked creators");
    } finally {
      // linkedom's window falls through to globalThis, so clear the handshake on both.
      Reflect.deleteProperty(window, "__AWESOMIC_SHELL__");
      Reflect.deleteProperty(globalThis, "__AWESOMIC_SHELL__");
    }
  });

  test("Manage replaces the account form with the Memory page instead of stacking a dialog", async () => {
    let navigation: import("../account-settings-step").AccountSettingsNavigation | undefined;
    useAuthStore.setState({
      user: {
        id: "user-1",
        email: "designer@example.com",
        name: "Studio Designer",
        avatarUrl: null,
        profilePublic: true,
      } as never,
      isLoading: false,
    });
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AccountSettingsPanel
            onNavigationChange={(next) => {
              navigation = next;
            }}
          />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const manage = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Manage",
    );
    if (!manage) throw new Error("missing Manage button");
    await act(async () => {
      manage.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // One surface, not a second modal over the first.
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);
    expect(container.textContent).toContain("Daily refresh");
    expect(container.textContent).toContain("Saved Memory");
    expect(container.textContent).not.toContain("Upload photo");
    expect(container.textContent).not.toContain("Delete account");

    // The header lives in the host, so the panel reports the level instead of drawing its own title.
    expect(navigation?.title).toBe("Memory");
    expect(navigation?.backTo).toBe(ACCOUNT_SETTINGS_ROOT_TITLE);
    if (!navigation?.onBack) throw new Error("missing back handler");
    await act(async () => {
      navigation?.onBack?.();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Upload photo");
    expect(container.textContent).toContain("Delete account");
  });

  test("a ?section= link opens its level directly, and Back clears the section from the URL", async () => {
    let navigation: import("../account-settings-step").AccountSettingsNavigation | undefined;
    let search = "";
    function LocationProbe() {
      search = useLocation().search;
      return null;
    }
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      isLoading: false,
    });
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/settings/account?section=memory&from=onboarding"]}>
          <AccountSettingsPanel
            onNavigationChange={(next) => {
              navigation = next;
            }}
          />
          <LocationProbe />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Saved Memory");
    expect(container.textContent).not.toContain("Upload photo");
    expect(navigation?.title).toBe("Memory");

    await act(async () => {
      navigation?.onBack?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Upload photo");
    // Only the section param goes; any other query state stays.
    expect(search).toBe("?from=onboarding");
  });

  test("stepping back up pops the step's history entry, so leaving settings never loops back into Memory", async () => {
    let navigation: import("../account-settings-step").AccountSettingsNavigation | undefined;
    let location = { pathname: "", search: "" };
    let goBack: NavigateFunction | undefined;
    function HistoryProbe() {
      location = useLocation();
      goBack = useNavigate();
      return null;
    }
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      isLoading: false,
    });
    const container = setupDom();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/tasks", "/settings/account"]} initialIndex={1}>
          <AccountSettingsPanel
            onNavigationChange={(next) => {
              navigation = next;
            }}
          />
          <HistoryProbe />
        </MemoryRouter>,
      );
      await settle();
    });

    const manage = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Manage",
    );
    if (!manage) throw new Error("missing Manage button");
    await act(async () => {
      manage.click();
      await settle();
    });
    expect(location.search).toBe("?section=memory");

    await act(async () => {
      navigation?.onBack?.();
      await settle();
    });
    expect(location.pathname).toBe("/settings/account");
    expect(location.search).toBe("");
    expect(container.textContent).toContain("Upload photo");

    // What the phone settings Back does: one step back leaves settings instead of reopening Memory.
    await act(async () => {
      goBack?.(-1);
      await settle();
    });
    expect(location.pathname).toBe("/tasks");
  });

  test("Back from a cold deep link replaces the entry instead of stacking the account root on top", async () => {
    let navigation: import("../account-settings-step").AccountSettingsNavigation | undefined;
    let location = { pathname: "", search: "" };
    let goBack: NavigateFunction | undefined;
    function HistoryProbe() {
      location = useLocation();
      goBack = useNavigate();
      return null;
    }
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      isLoading: false,
    });
    setupDom();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/new", "/settings/account?section=memory"]} initialIndex={1}>
          <AccountSettingsPanel
            onNavigationChange={(next) => {
              navigation = next;
            }}
          />
          <HistoryProbe />
        </MemoryRouter>,
      );
      await settle();
    });

    await act(async () => {
      navigation?.onBack?.();
      await settle();
    });
    expect(location.search).toBe("");
    await act(async () => {
      goBack?.(-1);
      await settle();
    });
    expect(location.pathname).toBe("/new");
  });

  test("the onboarding Import memory link opens the Import step", async () => {
    let navigation: import("../account-settings-step").AccountSettingsNavigation | undefined;
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      isLoading: false,
    });
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/settings/account?section=import-memory"]}>
          <AccountSettingsPanel
            onNavigationChange={(next) => {
              navigation = next;
            }}
          />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(navigation?.backTo).toBe("Memory");
    expect(container.textContent).not.toContain("Upload photo");
    expect(container.textContent).not.toContain("Saved Memory");
  });

  test("persists public-profile visibility immediately and reverts on failure without Save", async () => {
    useAuthStore.setState({
      user: {
        id: "user-1",
        email: "designer@example.com",
        name: "Studio Designer",
        avatarUrl: null,
        role: "user",
        teamId: "team-1",
        teamName: "Test Team",
        teamRole: "member",
        profilePublic: true,
      },
      token: "token",
      isLoading: false,
    });
    const container = setupDom();

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AccountSettingsPanel />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const profileSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    );
    if (!profileSwitch || !saveButton) throw new Error("missing profile controls");

    // The panel now renders the same Mira Switch the Memory page uses, so drive the real control.
    rejectVisibilityRequest = true;
    act(() => {
      profileSwitch.click();
    });
    expect(useAuthStore.getState().user?.profilePublic).toBe(false);
    expect(saveButton.disabled).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(visibilityRequests).toEqual([false]);
    expect(useAuthStore.getState().user?.profilePublic).toBe(true);
    expect(profileSwitch.getAttribute("aria-checked")).toBe("true");
  });

  test("Save says why it is unavailable, then that the profile saved", async () => {
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      token: "token",
      isLoading: false,
    });
    const container = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AccountSettingsPanel />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const form = container.querySelector("form");
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save");
    const status = () => container.querySelector('[data-slot="save-status"]');
    const nickname = container.querySelector<HTMLInputElement>('input[name="name"]');
    if (!form || !save || !nickname) throw new Error("missing profile form");

    // The grey button is explained, and named as its description for screen readers.
    expect(save.disabled).toBe(true);
    expect(status()?.textContent).toBe("No changes to save");
    expect(save.getAttribute("aria-describedby")).toBe(status()?.id ?? "missing");
    // Save belongs to the fields it saves: the self-saving sections sit outside its form.
    const profileSwitch = container.querySelector('[role="switch"]');
    expect(profileSwitch).not.toBeNull();
    expect(form.contains(profileSwitch)).toBe(false);
    expect(form.textContent).not.toContain("Delete account");
    expect(form.textContent).not.toContain("Memory");

    await typeInto(nickname, "Studio Lead");
    expect(status()?.textContent).toBe("Unsaved changes");
    expect(save.disabled).toBe(false);

    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => status()?.textContent === "Saved");
    expect(nameRequests).toEqual(["Studio Lead"]);
    expect(useAuthStore.getState().user?.name).toBe("Studio Lead");
    expect(status()?.textContent).toBe("Saved");
    expect(save.disabled).toBe(true);
  });

  test("switching Public profile keeps a nickname being edited, so Save still saves it", async () => {
    useAuthStore.setState({
      user: { id: "user-1", email: "designer@example.com", name: "Studio Designer", profilePublic: true } as never,
      token: "token",
      isLoading: false,
    });
    const container = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AccountSettingsPanel />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const nickname = container.querySelector<HTMLInputElement>('input[name="name"]');
    const profileSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save");
    if (!nickname || !profileSwitch || !save) throw new Error("missing profile controls");

    await typeInto(nickname, "Studio Lead");
    // A refused switch also rolls the user back, which must not reset the field either.
    rejectVisibilityRequest = true;
    act(() => {
      profileSwitch.click();
    });
    await waitFor(() => visibilityRequests.length === 1 && useAuthStore.getState().user?.profilePublic === true);
    expect(visibilityRequests).toEqual([false]);
    expect(useAuthStore.getState().user?.profilePublic).toBe(true);

    expect(nickname.value).toBe("Studio Lead");
    expect(save.disabled).toBe(false);
    expect(container.querySelector('[data-slot="save-status"]')?.textContent).toBe("Unsaved changes");
  });
});
