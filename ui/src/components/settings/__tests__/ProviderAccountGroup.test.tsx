import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  ProviderSubscriptionAccount,
  ProviderSubscriptionAccountUsage,
} from "../../../api/provider-subscriptions";
import { ProviderAccountGroup } from "../ProviderAccountGroup";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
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
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

const account = (overrides: Partial<ProviderSubscriptionAccount> = {}): ProviderSubscriptionAccount => ({
  id: "00000000-0000-4000-8000-000000000001",
  provider: "claude",
  label: "Work",
  status: "ready",
  position: 0,
  authEpoch: "00000000-0000-4000-8000-000000000002",
  credentialVersion: "1",
  riskAckVersion: 2,
  lastErrorCode: null,
  createdAt: "2026-07-26T12:00:00.000Z",
  updatedAt: "2026-07-26T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  connectionKind: "subscription",
  proxyBaseUrl: null,
  ...overrides,
});

function renderGroup(
  accounts: ProviderSubscriptionAccount[],
  options: {
    providerToggleEnabled?: boolean;
    disconnectOnly?: boolean;
    connectionEnabled?: boolean;
    busy?: boolean;
    usageByAccountId?: ReadonlyMap<string, ProviderSubscriptionAccountUsage>;
    usageResolved?: boolean;
    usageUnavailable?: boolean;
    inUseAccountId?: string | null;
  } = {},
): HTMLElement {
  const container = setupDom();
  act(() => {
    root?.render(
      <ProviderAccountGroup
        provider="claude"
        accounts={accounts}
        usageByAccountId={options.usageByAccountId ?? new Map()}
        usageResolved={options.usageResolved ?? false}
        usageUnavailable={options.usageUnavailable ?? false}
        inUseAccountId={options.inUseAccountId}
        providerToggleEnabled={options.providerToggleEnabled ?? true}
        disconnectOnly={options.disconnectOnly ?? false}
        connectionEnabled={options.connectionEnabled ?? true}
        busy={options.busy ?? false}
        onAdd={() => {}}
        onMove={async () => {}}
        onRename={async () => {}}
        onToggle={async () => {}}
        onReconnect={() => {}}
        onReviewTerms={() => {}}
        onDisconnect={async () => {}}
      />,
    );
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("ProviderAccountGroup", () => {
  const second = account({ id: "00000000-0000-4000-8000-000000000003", label: "Personal", position: 1 });
  const creditsBadge = (container: HTMLElement) => container.querySelector("ol + div [data-slot='badge']")?.textContent;

  test("marks the account the server picks for the next turn, even when it is not first", () => {
    const container = renderGroup([account({ status: "attention" }), second], { inUseAccountId: second.id });
    const rows = container.querySelectorAll("ol > li");

    expect(rows[0]?.textContent).not.toContain("In use");
    expect(rows[1]?.textContent).toContain("In use");
    expect(creditsBadge(container)).toBe("Fallback");
  });

  test("marks the fallback when no connected account will take the turn", () => {
    const container = renderGroup([account({ status: "disabled" })], { inUseAccountId: null });

    expect(container.querySelector("ol")?.textContent).not.toContain("In use");
    expect(creditsBadge(container)).toBe("In use");
  });

  test("marks nothing while the pick is unknown or the provider cannot run turns", () => {
    for (const options of [
      { inUseAccountId: undefined },
      { inUseAccountId: account().id, providerToggleEnabled: false },
      { inUseAccountId: null, disconnectOnly: true },
    ]) {
      const container = renderGroup([account()], options);

      expect(container.textContent).not.toContain("In use");
      expect(creditsBadge(container)).toBe("Fallback");
      act(() => root?.unmount());
      root = null;
    }
  });

  test("maps usage strictly by account ID and leaves a missing account record empty", () => {
    const personal = account({
      id: "00000000-0000-4000-8000-000000000003",
      label: "Personal account with an intentionally long private label",
      position: 1,
    });
    const usage = (accountId: string, turns: number): ProviderSubscriptionAccountUsage => ({
      accountId,
      windows: Object.fromEntries(
        (["24h", "7d", "30d"] as const).map((window) => [
          window,
          {
            turns,
            inputTokens: turns * 100,
            outputTokens: turns * 10,
            models: [turns === 3 ? "claude-work-model" : "must-not-cross-account"],
            lastUsedAt: "2026-08-03T11:00:00.000Z",
            studioCreditsSavedUsd: turns,
          },
        ]),
      ) as ProviderSubscriptionAccountUsage["windows"],
    });
    const container = renderGroup([account(), personal], {
      usageResolved: true,
      usageByAccountId: new Map([
        ["unrelated-id", usage("unrelated-id", 99)],
        [account().id, usage(account().id, 3)],
      ]),
    });
    const rows = container.querySelectorAll("ol > li");

    expect(rows[0]?.textContent).toContain("3 turns");
    expect(rows[0]?.textContent).toContain("claude-work-model");
    expect(rows[1]?.textContent).toContain("Personal-account usage is unavailable right now");
    expect(rows[1]?.textContent).not.toContain("99 turns");
  });

  test("does not call a still-loading missing record unavailable", () => {
    const container = renderGroup([account()], { usageResolved: false });

    expect(container.textContent).not.toContain("Personal-account usage is unavailable right now");
  });

  test("keeps account actions available when usage analytics are unavailable", () => {
    const container = renderGroup([account()], { usageUnavailable: true });

    expect(container.textContent).toContain("Personal-account usage is unavailable right now");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Manage Work"]')?.disabled).toBe(false);
  });

  test("renders ordered account status, funding copy, and fixed Studio fallback outside the list", () => {
    const container = renderGroup([
      account(),
      account({
        id: "00000000-0000-4000-8000-000000000003",
        label: "Personal",
        position: 1,
        status: "attention",
        lastErrorCode: "auth_expired",
      }),
    ]);

    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.querySelectorAll('ol > li[data-slot="item"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-slot="item-media"]')).toHaveLength(0);
    const ordinals = container.querySelectorAll("ol > li > span[aria-hidden='true']");
    expect(ordinals).toHaveLength(2);
    expect(ordinals[0]?.textContent).toBe("1");
    expect(ordinals[1]?.textContent).toBe("2");
    expect(container.querySelectorAll('[data-slot="item-content"]')).toHaveLength(2);
    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Needs attention");
    expect(container.textContent).toContain("Always available fallback");
    expect(container.textContent).toContain("using your subscription, sub-agents included");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move Work up"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move Personal down"]')?.disabled).toBe(true);
  });

  test("keeps accounts manageable while the provider toggle is off", () => {
    const container = renderGroup([account()], { providerToggleEnabled: false });

    expect(container.textContent).toContain("turned off in Available models");
    expect(container.querySelector('button[aria-label="Manage Work"]')).not.toBeNull();
  });

  test("a team-blocked provider keeps its accounts reachable for Disconnect and offers nothing else", () => {
    const container = renderGroup(
      [account({ status: "attention", riskAckVersion: 0, lastErrorCode: "auth_expired" })],
      {
        disconnectOnly: true,
      },
    );

    expect(container.textContent).toContain("Your team doesn't allow Claude");
    expect(container.textContent).not.toContain("turned off in Available models");
    expect(container.querySelector('button[aria-label="Manage Work"]')).not.toBeNull();
    const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");
    expect(buttons.some((text) => text.includes("Connect Claude"))).toBeFalse();
    expect(buttons.some((text) => text.includes("Reconnect"))).toBeFalse();
    expect(buttons.some((text) => text.includes("Review updated terms"))).toBeFalse();
    expect(container.querySelector('button[aria-label="Move Work up"]')).toBeNull();
    expect(container.textContent).toContain("You can only disconnect this account.");
    expect(container.textContent).not.toContain("Review and accept the latest account terms");
  });

  test("shows updated-terms recovery before an auth recovery", () => {
    const container = renderGroup([account({ status: "attention", riskAckVersion: 0, lastErrorCode: "auth_expired" })]);

    expect(container.textContent).toContain("Review updated terms");
    expect(container.textContent).not.toContain("Reconnect");
  });

  test("disables attention recovery when provider connections are off", () => {
    const container = renderGroup([account({ status: "attention", lastErrorCode: "auth_expired" })], {
      connectionEnabled: false,
    });
    const reconnect = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Reconnect"),
    );

    expect(reconnect?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("#add-claude-subscription")?.disabled).toBe(true);
  });

  test("locks every provider action while a provider-scoped mutation is pending", () => {
    const container = renderGroup(
      [
        account(),
        account({
          id: "00000000-0000-4000-8000-000000000003",
          label: "Personal",
          position: 1,
          status: "attention",
          lastErrorCode: "auth_expired",
        }),
      ],
      { busy: true },
    );

    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Manage Work"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move Personal up"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("#add-claude-subscription")?.disabled).toBe(true);
    const reconnect = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Reconnect"),
    );
    expect(reconnect?.disabled).toBe(true);
  });

  test("renders a personal connection row with its badge, URL and own usage but no reconnect", () => {
    const connection = account({
      label: "Codex proxy 1",
      status: "attention",
      lastErrorCode: "auth_expired",
      connectionKind: "custom_proxy",
      proxyBaseUrl: "https://proxy.example.com",
    });
    const window = {
      turns: 2,
      inputTokens: 200,
      outputTokens: 20,
      models: ["connection-model"],
      lastUsedAt: "2026-08-03T11:00:00.000Z",
      studioCreditsSavedUsd: 4,
    };
    const container = renderGroup([connection], {
      usageResolved: true,
      usageByAccountId: new Map([
        [connection.id, { accountId: connection.id, windows: { "24h": window, "7d": window, "30d": window } }],
      ]),
    });
    const row = container.querySelector("ol > li");

    expect(row?.textContent).toContain("Custom proxy");
    expect(row?.textContent).toContain("https://proxy.example.com");
    expect(row?.textContent).toContain(
      "through your proxy, including sub-agents and Agent Fusion helpers on this provider",
    );
    expect(row?.textContent).toContain("saved · 30d");
    expect(row?.textContent).toContain("2 turns");
    expect(row?.textContent).toContain("connection-model");
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("Reconnect"))).toBe(
      false,
    );
    expect(container.querySelector('button[aria-label="Manage Codex proxy 1"]')).not.toBeNull();
  });

  test("a v1 account stays Connected and usable with an updated-terms review", () => {
    const container = renderGroup([account({ riskAckVersion: 1 })]);

    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Ready for your next agent turn");
    expect(container.textContent).not.toContain("Review and accept the latest account terms");
    expect(container.textContent).toContain("Review updated terms");
  });

  // 2026-11-30: a v1 proxy first and a v2 subscription second. Every turn is
  // decided on the proxy (a runner turn refuses naming it), so the proxy row is
  // the one that is in use and the one that offers the terms.
  test("the in-use v1 proxy row is the row that offers the updated terms", () => {
    const proxy = account({
      label: "Work proxy",
      riskAckVersion: 1,
      connectionKind: "custom_proxy",
      proxyBaseUrl: "https://proxy.example.com",
    });
    const subscription = account({ id: "00000000-0000-4000-8000-000000000004", label: "Claude Max", position: 1 });
    const container = renderGroup([proxy, subscription], { inUseAccountId: proxy.id });
    const rows = container.querySelectorAll("ol > li");

    expect(rows[0]?.textContent).toContain("Work proxy");
    expect(rows[0]?.textContent).toContain("In use");
    expect(rows[0]?.textContent).toContain("Review updated terms");
    expect(rows[1]?.textContent).not.toContain("In use");
    expect(rows[1]?.textContent).not.toContain("Review updated terms");
  });

  test("keeps the updated-terms control on a custom proxy row", () => {
    const container = renderGroup([
      account({ riskAckVersion: 0, connectionKind: "custom_proxy", proxyBaseUrl: "https://proxy.example.com" }),
    ]);

    expect(container.textContent).toContain("Review updated terms");
  });

  test("renders no per-provider proxy button; proxies are added from the page-level action", () => {
    const container = renderGroup([]);

    expect(container.querySelector("#add-claude-custom-proxy")).toBeNull();
    expect(container.textContent).not.toContain("Connect custom proxy");
    expect(container.querySelector<HTMLButtonElement>("#add-claude-subscription")?.textContent).toContain(
      "Connect Claude",
    );
  });
});
