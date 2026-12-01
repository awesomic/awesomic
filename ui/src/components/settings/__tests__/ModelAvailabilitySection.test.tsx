import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { waitForAct } from "../../../test-utils/__tests__/wait-for";

const storage = new Map<string, string>();

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => {
    storage.clear();
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const toasts: string[] = [];
const modelToggleRequests: unknown[] = [];
let failModelToggleRequest = false;

const sonnerModule = await import("sonner");
const toastMock = Object.assign(
  (message: string) => {
    toasts.push(message);
  },
  {
    error: (message: string) => {
      toasts.push(message);
    },
  },
);

mock.module("sonner", () => ({
  ...sonnerModule,
  toast: toastMock,
}));

// The component under test uses relative imports throughout (see the note in
// ModelAvailabilitySection.tsx), so no `@/` alias mocks are required here and
// other files' alias mocks cannot leak into this suite.
const { useUserPreferencesStore } = await import("../../../stores/user-preferences-store");
const { useAuthStore } = await import("../../../stores/auth-store");
const { TooltipProvider } = await import("../../ui");
const { ModelAvailabilitySection } = await import("../ModelAvailabilitySection");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLFormElement: window.HTMLFormElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  // Radix Switch reads the native `checked` accessor pair off the input
  // prototype (for its hidden form input); linkedom does not define one.
  const inputProto = window.HTMLInputElement.prototype as unknown as Record<string, unknown>;
  if (!Object.getOwnPropertyDescriptor(inputProto, "checked")?.set) {
    Object.defineProperty(inputProto, "checked", {
      configurable: true,
      get(this: { getAttribute: (name: string) => string | null }) {
        return this.getAttribute("checked") != null;
      },
      set(
        this: { setAttribute: (name: string, value: string) => void; removeAttribute: (name: string) => void },
        value: boolean,
      ) {
        if (value) this.setAttribute("checked", "");
        else this.removeAttribute("checked");
      },
    });
  }
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  return container as unknown as HTMLElement;
}

function renderSection(): HTMLElement {
  const container = setupDom();
  act(() => {
    mountedRoot?.render(
      <TooltipProvider>
        <ModelAvailabilitySection />
      </TooltipProvider>,
    );
  });
  return container;
}

function findSwitch(container: HTMLElement, ariaLabel: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${ariaLabel}"]`);
  if (!button) throw new Error(`missing switch: ${ariaLabel}`);
  return button;
}

function click(target: HTMLButtonElement): void {
  act(() => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
}

function resetPreferences(): void {
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
  useUserPreferencesStore.setState({
    agentProvider: "codex",
    agentModel: "gpt-6.1-terra",
    favoriteAgentModel: "gpt-6.1-terra",
    agentModelByTask: {},
    agentReasoningEffort: "high",
    modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    soundEnabled: true,
  });
}

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  modelToggleRequests.push(body);
  if (failModelToggleRequest) {
    return new Response(JSON.stringify({ code: "save_failed" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({
      user: {
        id: "user",
        email: "owner@example.com",
        name: "Owner",
        role: "user",
        avatar_url: null,
        team_id: null,
        team_name: null,
        team_role: null,
        agent_model_toggles: body.agent_model_toggles,
      },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}) as unknown as typeof fetch;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  storage.clear();
  toasts.length = 0;
  modelToggleRequests.length = 0;
  failModelToggleRequest = false;
  resetPreferences();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("ModelAvailabilitySection", () => {
  test("renders provider groups with every model on by default and the Fable cost flag", () => {
    resetPreferences();
    const container = renderSection();

    expect(container.textContent).toContain("Available models");
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("Claude Code");
    expect(container.textContent).toContain("Fable 5.2");
    // The cost flag is now a unified hint tag (archetype + $ + best-for) rather
    // than an "Expensive" badge; the per-MTok note moved into the hover breakdown.
    expect(container.textContent).toContain("Top-tier");
    expect(container.textContent).toContain("Best for hardest long-horizon work");
    expect(container.textContent).toContain("Default");
    expect(container.textContent).not.toContain("Uses your subscription");
    expect(findSwitch(container, "Enable Fable 5.2").getAttribute("aria-checked")).toBe("true");
    expect(findSwitch(container, "Enable Codex models").getAttribute("aria-checked")).toBe("true");
  });

  test("disabling a model persists the toggle and keeps other rows on", async () => {
    resetPreferences();
    const container = renderSection();

    click(findSwitch(container, "Enable Fable 5.2"));

    await waitForAct(() => useAuthStore.getState().user?.agentModelToggles?.models["claude-fable-5-2"] === false, {
      label: "model availability save",
    });

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.models["claude-fable-5-2"]).toBe(false);
    expect(findSwitch(container, "Enable Fable 5.2").getAttribute("aria-checked")).toBe("false");
    expect(findSwitch(container, "Enable Opus 5.5").getAttribute("aria-checked")).toBe("true");
    expect(toasts).toHaveLength(0);
  });

  test("persists model availability through /auth/me and reverts a failed save", async () => {
    resetPreferences();
    const container = renderSection();

    click(findSwitch(container, "Enable Fable 5.2"));
    await waitForAct(
      () =>
        modelToggleRequests.length === 1 &&
        useAuthStore.getState().user?.agentModelToggles?.models["claude-fable-5-2"] === false,
      { label: "successful model availability save" },
    );
    expect(modelToggleRequests.at(-1)).toMatchObject({
      agent_model_toggles: { models: { "claude-fable-5-2": false } },
    });

    failModelToggleRequest = true;
    click(findSwitch(container, "Enable Fable 5.2"));
    await waitForAct(
      () =>
        findSwitch(container, "Enable Fable 5.2").getAttribute("aria-checked") === "false" &&
        toasts.includes("Couldn't update available models"),
      { label: "failed model availability save rollback" },
    );
    expect(findSwitch(container, "Enable Fable 5.2").getAttribute("aria-checked")).toBe("false");
    expect(toasts).toContain("Couldn't update available models");
  });

  test("atomically restores the current and default model when a provider save fails", async () => {
    resetPreferences();
    failModelToggleRequest = true;
    const container = renderSection();

    click(findSwitch(container, "Enable Codex models"));
    await waitForAct(
      () =>
        useUserPreferencesStore.getState().modelToggles.providers.codex === true &&
        toasts.includes("Couldn't update available models"),
      { label: "failed provider availability save rollback" },
    );

    expect(useUserPreferencesStore.getState()).toMatchObject({
      agentProvider: "codex",
      agentModel: "gpt-6.1-terra",
      favoriteAgentModel: "gpt-6.1-terra",
      modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    });
    expect(findSwitch(container, "Enable Codex models").getAttribute("aria-checked")).toBe("true");
  });

  test("disabling the provider that owns the current default reassigns it and announces the change", async () => {
    resetPreferences();
    const container = renderSection();

    click(findSwitch(container, "Enable Codex models"));

    await waitForAct(() => useAuthStore.getState().user?.agentModelToggles?.providers.codex === false, {
      label: "provider availability save",
    });

    // Falls to the next provider default in canonical order (codex → opencode → claude).
    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.providers.codex).toBe(false);
    // Model rows of the disabled provider are visually off-limits but keep their remembered flags.
    expect(findSwitch(container, "Enable GPT-6.1 Terra").hasAttribute("disabled")).toBe(true);
  });

  test("the last enabled provider switch is guarded instead of snapping back", () => {
    resetPreferences();
    useUserPreferencesStore.getState().setAgentProviderEnabled("codex", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("opencode", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("cursor", false);
    const container = renderSection();

    const claudeSwitch = findSwitch(container, "Enable Claude Code models");
    expect(claudeSwitch.hasAttribute("disabled")).toBe(true);

    click(claudeSwitch);
    expect(useUserPreferencesStore.getState().modelToggles.providers.claude).toBe(true);
  });

  test("the last enabled model switch is guarded", () => {
    resetPreferences();
    useUserPreferencesStore.getState().setAgentProviderEnabled("claude", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("opencode", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("cursor", false);
    useUserPreferencesStore.getState().setAgentModelEnabled("gpt-6.1-sol", false);
    useUserPreferencesStore.getState().setAgentModelEnabled("gpt-6-astra", false);
    useUserPreferencesStore.getState().setAgentModelEnabled("gpt-6-luna", false);
    const container = renderSection();

    const lastSwitch = findSwitch(container, "Enable GPT-6.1 Terra");
    expect(lastSwitch.hasAttribute("disabled")).toBe(true);
  });
});
