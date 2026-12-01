import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  type ProviderSubscriptionAccount,
  type ProviderSubscriptionProvider,
} from "../../../api/provider-subscriptions";
import { PROVIDER_CUSTOM_PROXY_RISK_SUMMARY } from "../provider-subscription-ui";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

let root: Root | null = null;
const NETWORK_DELAY_MS = 10;
const SETTLE_TIMEOUT_MS = 2_000;
const originalFetch = globalThis.fetch;

interface Capture {
  url: string;
  method: string;
  body: unknown;
}

function mockResponses(responses: { json: unknown; status?: number }[]): Capture[] {
  const captures: Capture[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const next = responses[Math.min(captures.length - 1, responses.length - 1)] ?? { json: {} };
    // request() hashes the body off the event loop and a real fetch answers later: wait on the dialog, never a tick.
    return new Promise<Response>((resolve) =>
      setTimeout(
        () =>
          resolve(
            new Response(JSON.stringify(next.json), {
              status: next.status ?? 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        NETWORK_DELAY_MS,
      ),
    );
  }) as unknown as typeof fetch;
  return captures;
}

function mockJson(json: unknown, status = 200): Capture[] {
  return mockResponses([{ json, status }]);
}

const ACCOUNT = {
  id: "00000000-0000-4000-8000-000000000001",
  provider: "codex",
  label: "Codex proxy 1",
  status: "ready",
  position: 0,
  auth_epoch: "00000000-0000-4000-8000-000000000002",
  credential_version: "1",
  risk_ack_version: 1,
  last_error_code: null,
  created_at: "2026-07-26T12:00:00.000Z",
  updated_at: "2026-07-26T12:00:00.000Z",
  last_used_at: null,
  revoked_at: null,
  connection_kind: "custom_proxy",
  proxy_base_url: "https://proxy.example.com",
};

const EXISTING_CLAUDE_PROXY: ProviderSubscriptionAccount = {
  id: "00000000-0000-4000-8000-000000000003",
  provider: "claude",
  label: "Claude proxy 1",
  status: "ready",
  position: 0,
  authEpoch: "00000000-0000-4000-8000-000000000004",
  credentialVersion: "1",
  riskAckVersion: 1,
  lastErrorCode: null,
  createdAt: "2026-07-26T12:00:00.000Z",
  updatedAt: "2026-07-26T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  connectionKind: "custom_proxy",
  proxyBaseUrl: "https://PROXY.example.com/",
};

async function renderDialog(
  props: Partial<{
    open: boolean;
    enabledProviders: ProviderSubscriptionProvider[];
    existingAccounts: ProviderSubscriptionAccount[];
    onOpenChange: (open: boolean) => void;
    onConnected: () => Promise<void>;
  }> = {},
): Promise<{ body: HTMLElement; rerender: (open: boolean) => void }> {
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
  const { ProviderCustomProxyDialog } = await import("../ProviderCustomProxyDialog");
  root = createRoot(container);
  const render = (open: boolean) => {
    act(() => {
      root?.render(
        <ProviderCustomProxyDialog
          open={open}
          enabledProviders={props.enabledProviders ?? ["claude", "codex"]}
          existingAccounts={props.existingAccounts ?? []}
          onOpenChange={props.onOpenChange ?? (() => {})}
          onConnected={props.onConnected ?? (async () => {})}
        />,
      );
    });
  };
  render(props.open ?? true);
  return { body: document.body as unknown as HTMLElement, rerender: render };
}

function input(body: HTMLElement, labelText: string): HTMLInputElement {
  const label = [...body.querySelectorAll("label")].find((item) => item.textContent?.startsWith(labelText));
  const field = document.getElementById(label?.getAttribute("for") ?? "");
  if (!(field instanceof HTMLInputElement)) throw new Error(`missing input: ${labelText}`);
  return field;
}

function inputValue(field: HTMLInputElement, value: string) {
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function providerCheckbox(body: HTMLElement, provider: ProviderSubscriptionProvider): HTMLElement {
  const match = body.querySelector<HTMLElement>(`#custom-proxy-provider-${provider}`);
  if (!match) throw new Error(`missing provider checkbox: ${provider}`);
  return match;
}

function checkProviders(body: HTMLElement, providers: ProviderSubscriptionProvider[]) {
  for (const provider of providers) act(() => providerCheckbox(body, provider).click());
}

function acknowledge(body: HTMLElement) {
  const boxes = body.querySelectorAll<HTMLElement>('[role="checkbox"]');
  act(() => boxes[boxes.length - 1]?.click());
}

function fillForm(body: HTMLElement, providers: ProviderSubscriptionProvider[], label = "") {
  inputValue(input(body, "Base URL"), "https://proxy.example.com");
  inputValue(input(body, "Token"), "secret-token");
  if (label) inputValue(input(body, "Account label"), label);
  checkProviders(body, providers);
  acknowledge(body);
}

function alertLines(body: HTMLElement): string[] {
  return [...(body.querySelector('[role="alert"]')?.querySelectorAll("p") ?? [])].map((p) => p.textContent ?? "");
}

function buttonNamed(body: HTMLElement, name: string): HTMLButtonElement {
  const match = [...body.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === name,
  );
  if (!match) throw new Error(`missing ${name} button`);
  return match;
}

function connectButton(body: HTMLElement): HTMLButtonElement {
  return buttonNamed(body, "Connect proxy");
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Clicks Connect and waits until the dialog is no longer busy (Cancel re-enabled): every request answered.
 * Assumes the test keeps `open` true, so the dialog stays mounted after a full success.
 */
async function submitAndSettle(body: HTMLElement): Promise<void> {
  act(() => connectButton(body).click());
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (buttonNamed(body, "Cancel").disabled) {
    if (Date.now() > deadline) throw new Error("the dialog stayed busy after Connect");
    await flush();
  }
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  globalThis.fetch = originalFetch;
  storage.clear();
});

describe("ProviderCustomProxyDialog", () => {
  test("shows the proxy URL rule inline for http and private hosts, accepts public https", async () => {
    const { body } = await renderDialog();
    const url = input(body, "Base URL");
    expect(url.getAttribute("type")).toBe("url");
    expect(body.textContent).toContain("Add custom proxy");
    expect(body.textContent).toContain(
      "Proxy root URL, e.g. https://proxy.example.com. Codex requests go to <root>/v1, Claude Code requests to <root>/v1/messages.",
    );

    inputValue(url, "http://proxy.example.com");
    expect(body.textContent).toContain(PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_url_invalid);
    expect(url.getAttribute("aria-invalid")).toBe("true");

    inputValue(url, "https://192.168.1.10:8080");
    expect(body.textContent).toContain(PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_url_invalid);

    inputValue(url, "https://proxy.example.com");
    expect(body.textContent).not.toContain(PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_url_invalid);
    expect(url.getAttribute("aria-invalid")).toBe("false");
  });

  test("keeps submit disabled until a provider is checked, the URL is valid, the token is set, and the terms are acknowledged", async () => {
    const { body } = await renderDialog();
    const connect = connectButton(body);
    for (const line of PROVIDER_CUSTOM_PROXY_RISK_SUMMARY) expect(body.textContent).toContain(line);
    expect(body.textContent).toContain("Use this proxy for");
    expect(connect.disabled).toBe(true);

    inputValue(input(body, "Base URL"), "https://proxy.example.com");
    inputValue(input(body, "Token"), "short7c");
    expect(connect.disabled).toBe(true);
    inputValue(input(body, "Token"), "secret-token");
    expect(input(body, "Token").getAttribute("type")).toBe("password");
    acknowledge(body);
    expect(connect.disabled).toBe(true);

    checkProviders(body, ["codex"]);
    expect(providerCheckbox(body, "codex").getAttribute("aria-checked")).toBe("true");
    expect(connect.disabled).toBe(false);

    checkProviders(body, ["codex"]);
    expect(connect.disabled).toBe(true);
  });

  test("disables a provider whose connections are not enabled and says why", async () => {
    const { body } = await renderDialog({ enabledProviders: ["codex"] });

    expect(providerCheckbox(body, "claude").hasAttribute("disabled")).toBe(true);
    expect(providerCheckbox(body, "codex").hasAttribute("disabled")).toBe(false);
    expect(body.textContent).toContain("Claude subscription connections are not enabled here yet.");
    expect(body.textContent).not.toContain("Codex subscription connections are not enabled here yet.");
  });

  test("submits one request per checked provider, Claude first, with the same URL, token, and label", async () => {
    const captures = mockJson({ account: ACCOUNT });
    const events: string[] = [];
    const { body } = await renderDialog({
      onOpenChange: (open) => events.push(`open:${open}`),
      onConnected: async () => {
        events.push("connected");
      },
    });
    inputValue(input(body, "Base URL"), " https://proxy.example.com ");
    inputValue(input(body, "Token"), "secret-token");
    inputValue(input(body, "Account label"), "Work proxy");
    checkProviders(body, ["codex", "claude"]);
    acknowledge(body);
    await submitAndSettle(body);

    expect(captures).toHaveLength(2);
    expect(captures.map((capture) => capture.method)).toEqual(["POST", "POST"]);
    expect(captures[0]?.url).toMatch(/\/provider-subscription-custom-proxies$/);
    expect(captures.map((capture) => capture.body)).toEqual([
      {
        provider: "claude",
        label: "Work proxy",
        base_url: "https://proxy.example.com",
        token: "secret-token",
        risk_ack_version: 2,
      },
      {
        provider: "codex",
        label: "Work proxy",
        base_url: "https://proxy.example.com",
        token: "secret-token",
        risk_ack_version: 2,
      },
    ]);
    expect(events).toEqual(["connected", "open:false"]);
  });

  test("omits the label when blank", async () => {
    const captures = mockJson({ account: ACCOUNT });
    const { body } = await renderDialog();
    fillForm(body, ["codex"]);
    await submitAndSettle(body);

    expect(captures).toHaveLength(1);
    expect(captures[0]?.body).toEqual({
      provider: "codex",
      base_url: "https://proxy.example.com",
      token: "secret-token",
      risk_ack_version: 2,
    });
  });

  test("renders the mapped copy for a backend validation failure and stays open", async () => {
    mockJson({ code: "proxy_validation_failed", message: "raw diagnostic must not render" }, 400);
    const events: string[] = [];
    const { body } = await renderDialog({ onOpenChange: (open) => events.push(`open:${open}`) });
    fillForm(body, ["codex"]);
    await submitAndSettle(body);

    expect(alertLines(body)).toEqual([`Codex: ${PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_validation_failed}`]);
    expect(body.textContent).not.toContain("raw diagnostic");
    expect(events).toEqual([]);
  });

  test("skips a provider that already has a proxy at the same URL without a request", async () => {
    const captures = mockJson({ account: ACCOUNT });
    const events: string[] = [];
    const { body } = await renderDialog({
      existingAccounts: [EXISTING_CLAUDE_PROXY],
      onOpenChange: (open) => events.push(`open:${open}`),
      onConnected: async () => {
        events.push("connected");
      },
    });
    fillForm(body, ["claude", "codex"]);
    await submitAndSettle(body);

    expect(captures).toHaveLength(1);
    expect(captures[0]?.body).toMatchObject({ provider: "codex" });
    expect(alertLines(body)).toEqual(["Claude already has a proxy at this URL", "Codex: connected"]);
    expect(events).toEqual(["connected"]);
    expect(providerCheckbox(body, "claude").getAttribute("aria-checked")).toBe("true");
    expect(providerCheckbox(body, "codex").getAttribute("aria-checked")).toBe("false");
  });

  test("keeps the dialog open on partial failure, reports per provider, and unchecks the connected one", async () => {
    mockResponses([
      { json: { account: ACCOUNT } },
      { json: { code: "proxy_validation_failed", message: "raw" }, status: 400 },
    ]);
    const events: string[] = [];
    const { body } = await renderDialog({
      onOpenChange: (open) => events.push(`open:${open}`),
      onConnected: async () => {
        events.push("connected");
      },
    });
    fillForm(body, ["claude", "codex"], "Work proxy");
    await submitAndSettle(body);

    expect(alertLines(body)).toEqual([
      "Claude: connected",
      `Codex: ${PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_validation_failed}`,
    ]);
    expect(events).toEqual(["connected"]);
    expect(providerCheckbox(body, "claude").getAttribute("aria-checked")).toBe("false");
    expect(providerCheckbox(body, "codex").getAttribute("aria-checked")).toBe("true");
    expect(input(body, "Base URL").value).toBe("https://proxy.example.com");
    expect(input(body, "Token").value).toBe("secret-token");
    expect(input(body, "Account label").value).toBe("Work proxy");
    expect(connectButton(body).disabled).toBe(false);
  });

  test("clears the token and provider selection when the dialog closes", async () => {
    const { body, rerender } = await renderDialog();
    inputValue(input(body, "Base URL"), "https://proxy.example.com");
    inputValue(input(body, "Token"), "secret-token");
    checkProviders(body, ["claude"]);
    expect(input(body, "Token").value).toBe("secret-token");

    rerender(false);
    rerender(true);

    expect(input(body, "Token").value).toBe("");
    expect(input(body, "Base URL").value).toBe("");
    expect(providerCheckbox(body, "claude").getAttribute("aria-checked")).toBe("false");
    expect(connectButton(body).disabled).toBe(true);
  });
});
