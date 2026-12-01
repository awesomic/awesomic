import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProviderSubscriptionAccount } from "../../../api/provider-subscriptions";
import { PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE } from "../provider-subscription-ui";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function renderDialog(
  provider: "claude" | "codex",
  account: ProviderSubscriptionAccount | null = null,
): Promise<HTMLElement> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const getComputedStyle = () =>
    ({
      marginLeft: "0",
      marginRight: "0",
      marginTop: "0",
      paddingLeft: "0",
      paddingRight: "0",
      paddingTop: "0",
    }) as CSSStyleDeclaration;
  Object.assign(window, { getComputedStyle });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1 },
    getComputedStyle,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  const { ProviderConnectDialog } = await import("../ProviderSubscriptionDialogs");
  root = createRoot(container);
  act(() => {
    root?.render(
      <ProviderConnectDialog
        open
        provider={provider}
        account={account}
        onOpenChange={() => {}}
        onConnected={async () => {}}
      />,
    );
  });
  return document.body as unknown as HTMLElement;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("ProviderConnectDialog connection experience", () => {
  test("keeps Claude setup calm, concise, and gated on clear consent", async () => {
    const body = await renderDialog("claude");
    const connect = [...body.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Connect Claude",
    );

    expect(body.querySelector('[data-slot="dialog-title"]')?.textContent).toBe("Connect Claude");
    expect(body.textContent).toContain("Use your Claude subscription for agent turns you start in Awesomic.");
    expect(body.textContent).toContain("Create a setup token");
    expect(body.textContent).toContain("Paste the token");
    // The steps are numbered by the list, not by a "Step N:" prefix in the title.
    expect(body.textContent).not.toMatch(/Step \d+:/);
    expect(body.textContent).toContain("Connect Claude");
    expect(body.textContent).toContain("Used only for agent turns you start");
    expect(body.textContent).toContain("Model usage comes from your provider plan");
    expect(body.textContent).toContain("Temporarily available to trusted software during your turns");
    expect(body.textContent).not.toContain("security risks");
    expect(body.textContent).not.toContain("could potentially read or misuse");
    expect(body.querySelector('[data-slot="collapsible-trigger"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(body.textContent).toContain("I agree to connect this account to ");
    expect(connect?.disabled).toBe(true);
  });

  test("makes the Codex next action obvious", async () => {
    const body = await renderDialog("codex");

    expect(body.querySelector('[data-slot="dialog-title"]')?.textContent).toBe("Connect Codex");
    expect(body.textContent).toContain("Use your Codex subscription for agent turns you start in Awesomic.");
    expect(body.textContent).toContain("Create a one-time code");
    expect(body.textContent).toContain("Open OpenAI and enter the code");
    expect(body.textContent).toContain("Return to Awesomic");
    expect(body.textContent).not.toMatch(/Step \d+:/);
    expect(body.textContent).toContain("Create one-time code");
  });

  test("keeps Claude reconnect instructions accurate without a new consent checkbox", async () => {
    const body = await renderDialog("claude", {
      id: "claude-account",
      provider: "claude",
      label: "Work",
      status: "ready",
      position: 0,
      authEpoch: "epoch",
      credentialVersion: "1",
      riskAckVersion: 2,
      lastErrorCode: null,
      createdAt: "2026-08-28T00:00:00.000Z",
      updatedAt: "2026-08-28T00:00:00.000Z",
      lastUsedAt: null,
      revokedAt: null,
      connectionKind: "subscription",
      proxyBaseUrl: null,
    });

    expect(body.querySelector('[data-slot="dialog-title"]')?.textContent).toBe("Reconnect Claude");
    expect(body.textContent).toContain("Connect Claude");
    expect(body.textContent).toContain("Select Connect Claude to finish.");
    expect(body.textContent).not.toContain("check the box");
    expect(body.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
  });

  test("expands every disclosure paragraph and places the one consent control after the fields", async () => {
    const body = await renderDialog("codex");
    const trigger = body.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]');
    expect(trigger).not.toBeNull();

    act(() => trigger?.click());

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const disclosure = body.querySelector('[aria-label="Account connection details"]');
    expect(disclosure?.querySelectorAll("p")).toHaveLength(PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE.length);
    for (const paragraph of PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE) {
      expect(disclosure?.textContent).toContain(paragraph);
    }

    const labelInput = body.querySelector<HTMLInputElement>('input[placeholder="Work or Personal"]');
    const checkbox = body.querySelector<HTMLElement>('[role="checkbox"]');
    const connect = [...body.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Create one-time code",
    );
    const elements = [...body.querySelectorAll("*")];
    expect(elements.indexOf(labelInput as Element)).toBeLessThan(elements.indexOf(checkbox as Element));
    expect(body.querySelectorAll('[role="checkbox"]')).toHaveLength(1);
    expect(connect?.disabled).toBe(true);
    act(() => checkbox?.click());
    expect(connect?.disabled).toBe(false);
  });
});
