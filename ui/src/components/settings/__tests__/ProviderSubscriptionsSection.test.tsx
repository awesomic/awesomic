import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage ??= {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

// Relative imports: other test files register `@/` alias mocks that persist across files.
const { useAuthStore } = await import("../../../stores/auth-store");
const { ProviderSubscriptionsSection } = await import("../ProviderSubscriptionsSection");

const originalFetch = globalThis.fetch;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  globalThis.fetch = originalFetch;
  useAuthStore.setState({ user: null });
});

function renderWithTeamFlags(
  featureFlags: unknown,
  options: { user?: Record<string, unknown>; fetch?: typeof fetch } = {},
): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  // The section reads the URL hash to scroll to a linked account; linkedom has no location.
  Object.assign(window, { location: new URL("http://localhost/settings/agent") });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // By default the section's loads never settle; the header (and its button) renders regardless.
  globalThis.fetch = options.fetch ?? ((() => new Promise<Response>(() => {})) as unknown as typeof fetch);
  useAuthStore.setState({
    user: {
      id: "user-a",
      email: "a@example.com",
      name: "A",
      role: "user",
      avatarUrl: null,
      teamId: "team-a",
      teamName: "Team A",
      teamRole: "member",
      featureFlags,
      ...options.user,
    } as never,
  });
  const host = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(host as unknown as Element);
  act(() => root?.render(<ProviderSubscriptionsSection />));
  return host;
}

describe("ProviderSubscriptionsSection custom proxy gate", () => {
  test("offers Add proxy when an admin turned custom proxy on for the team", () => {
    // The live payload arrives camelCased by the API client; the snake form is the raw column.
    for (const flags of [{ customProxy: true }, { custom_proxy: true }]) {
      const host = renderWithTeamFlags(flags);
      expect(host.querySelector("#add-custom-proxy")?.textContent).toContain("Add proxy");
      act(() => root?.unmount());
    }
  });

  test("hides Add proxy while the team flag is off or missing", () => {
    expect(renderWithTeamFlags({}).querySelector("#add-custom-proxy")).toBeNull();
    act(() => root?.unmount());
    expect(renderWithTeamFlags({ custom_proxy: false }).querySelector("#add-custom-proxy")).toBeNull();
  });
});

describe("ProviderSubscriptionsSection when the team allows no provider", () => {
  // An empty member list is "nothing allowed", so every provider is hidden
  // unless an account is stored. The accounts are not known until they load.
  const nothingAllowed = { user: { teamAllowedAgentModels: [] } };

  test("stays on screen while the accounts load, since a stored one must stay disconnectable", () => {
    expect(renderWithTeamFlags({}, nothingAllowed).querySelector("[role=status]")).not.toBeNull();
  });

  test("offers Try again when the accounts fail to load, instead of disappearing", async () => {
    // A 4xx: the API client retries 5xx with backoff, which outlasts this test.
    const host = renderWithTeamFlags(
      {},
      { ...nothingAllowed, fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch },
    );
    await act(async () => {
      for (let tick = 0; tick < 20 && !host.querySelector("[role=alert]"); tick++) await Bun.sleep(5);
    });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Try again");
  });
});
