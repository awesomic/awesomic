import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import { ProviderAuthFailureCard } from "../ProviderAuthTranscriptCards";

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROXY_ID = "81000000-0000-4000-8000-000000000008";
const SUBSCRIPTION_ID = "82000000-0000-4000-8000-000000000008";
const originalFetch = globalThis.fetch;
let mountedRoot: Root | null = null;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = window;
  globals.document = window.document;
  globals.HTMLElement = window.HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement;
  globals.HTMLAnchorElement = window.HTMLAnchorElement;
  globals.Event = window.Event;
  globals.Element = window.Element;
  globals.Node = window.Node;
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing root");
  return root as unknown as HTMLElement;
}

function account(id: string, label: string, connectionKind: "subscription" | "custom_proxy") {
  return {
    id,
    provider: "claude",
    label,
    status: "ready",
    position: id === PROXY_ID ? 0 : 1,
    auth_epoch: "90000000-0000-4000-8000-000000000009",
    credential_version: "1",
    risk_ack_version: id === PROXY_ID ? 1 : 2,
    last_error_code: null,
    created_at: "2026-11-30T21:00:00.000Z",
    updated_at: "2026-11-30T21:00:00.000Z",
    last_used_at: null,
    revoked_at: null,
    connection_kind: connectionKind,
    proxy_base_url: connectionKind === "custom_proxy" ? "https://proxy.example.com" : null,
  };
}

/** The two reads the card makes: the owner-only provenance, then the owner's own accounts. */
function installApi(owner: boolean): string[] {
  const urls: string[] = [];
  globalThis.fetch = mock((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    const json = (status: number, body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    if (url.includes("/provider-subscription-provenance/")) {
      // The route answers only the turn's author; anyone else gets a 404.
      return owner
        ? json(200, {
            provenance: {
              auth_source: "studio",
              provider: "claude",
              funding_source: "studio",
              account_label: null,
              fallback_reason: "risk_ack_required",
            },
          })
        : json(404, { error: { code: "not_found", message: "Not found" } });
    }
    if (url.includes("/provider-subscription-accounts")) {
      return json(200, {
        accounts: [
          account(PROXY_ID, "Work proxy", "custom_proxy"),
          account(SUBSCRIPTION_ID, "Claude Max", "subscription"),
        ],
      });
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  }) as unknown as typeof fetch;
  return urls;
}

function refusal(accountId?: string): AgentEventEnvelope {
  return {
    id: "refused-lifecycle",
    sessionId: "50000000-0000-4000-8000-000000000005",
    seq: 3,
    role: "system",
    messageType: "lifecycle",
    content: {
      type: "lifecycle",
      status: "error",
      errorCode: "risk_ack_required",
      provider: "claude",
      ...(accountId ? { accountId } : {}),
    },
    parentId: "60000000-0000-4000-8000-000000000006",
    subagentId: null,
    createdAt: "2026-11-30T21:59:00.000Z",
  } as AgentEventEnvelope;
}

async function renderCard(envelope: AgentEventEnvelope): Promise<HTMLElement> {
  const container = installDom();
  mountedRoot = createRoot(container);
  await act(async () => {
    mountedRoot?.render(
      <MemoryRouter>
        <ProviderAuthFailureCard envelope={envelope} taskId="task-1" originalPrompt={undefined} retryContext={null} />
      </MemoryRouter>,
    );
  });
  // Let the provenance read, then the account list read, settle.
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return container;
}

// 2026-11-30: an Agent37 turn was refused for the runner terms and the card said
// only "Your Claude account needs updated terms". The owner had two accounts and
// accepted the terms on the wrong one. The card now names the account.
describe("the runner-terms card names the account it is about", () => {
  test("its owner sees the account's own label", async () => {
    const urls = installApi(true);
    const container = await renderCard(refusal(PROXY_ID));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Your Work proxy needs updated terms");
    expect(container.textContent).not.toContain("Claude Max");
    expect(container.querySelector('a[href="/settings/models#ai-accounts"]')?.textContent).toBe(
      "Manage in Models settings",
    );
    expect(urls.some((url) => url.includes("/provider-subscription-accounts"))).toBe(true);
  });

  test("anyone else viewing the chat never sees the label, and the owner's accounts are never read", async () => {
    const urls = installApi(false);
    const container = await renderCard(refusal(PROXY_ID));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "A personal Claude account needs updated terms",
    );
    expect(container.textContent).not.toContain("Work proxy");
    expect(urls.some((url) => url.includes("/provider-subscription-accounts"))).toBe(false);
  });

  test("a refusal written before the account was named, or about an account since removed, keeps the generic title", async () => {
    installApi(true);
    const older = await renderCard(refusal());
    expect(older.querySelector('[role="alert"]')?.textContent).toContain("Your Claude account needs updated terms");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;

    installApi(true);
    const removed = await renderCard(refusal("83000000-0000-4000-8000-000000000008"));
    expect(removed.querySelector('[role="alert"]')?.textContent).toContain("Your Claude account needs updated terms");
  });
});
