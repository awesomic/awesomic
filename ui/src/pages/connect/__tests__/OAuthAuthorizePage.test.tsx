import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ApiError } from "@/api/client";
import type { OAuthAuthorizeContext } from "@/api/connect";

const auth = {
  user: { id: "user-1", email: "person@example.test" },
  isLoading: false,
  logout: mock(async () => {}),
  checkSession: mock(async () => {
    auth.user = null;
  }),
};
const context = {
  clientId: "client-1",
  clientName: "A client",
  redirectUri: "https://client.example/callback",
  state: "state-1",
  scopes: ["read", "chat"] as OAuthAuthorizeContext["scopes"],
  resource: "https://studio.example/mcp",
  nonce: "nonce-1",
};
let contextResult: unknown = context;
let consentResult: unknown = { redirectTo: "https://client.example/callback?code=code-1&state=state-1" };
const contextCalls: string[] = [];
const consentCalls: unknown[] = [];
let toggleChat: ((value: boolean) => void) | null = null;

mock.module("@/api/connect", () => ({
  getOAuthAuthorizeContext: async (query: string) => {
    contextCalls.push(query);
    if (contextResult instanceof Error) throw contextResult;
    return contextResult;
  },
  postOAuthConsent: async (input: unknown) => {
    consentCalls.push(input);
    if (consentResult instanceof Error) throw consentResult;
    return consentResult;
  },
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: <T,>(selector: (state: typeof auth) => T): T => selector(auth),
}));
mock.module("@/components/ui", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...props
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement("button", { ...props, type: "button", disabled, onClick }, children),
  Checkbox: MockCheckbox,
  Card: ({ children, ...props }: { children: React.ReactNode }) => createElement("section", props, children),
  CardContent: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  Empty: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  EmptyContent: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  EmptyDescription: ({ children }: { children: React.ReactNode }) => createElement("p", null, children),
  EmptyHeader: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  EmptyTitle: ({ children }: { children: React.ReactNode }) => createElement("h1", null, children),
  Skeleton: () => createElement("div", { "data-testid": "skeleton" }),
}));

function MockCheckbox({
  checked,
  onCheckedChange,
  disabled,
  ...props
}: {
  checked: boolean;
  onCheckedChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  toggleChat = onCheckedChange;
  return createElement("input", {
    ...props,
    type: "checkbox",
    checked,
    disabled,
    onClick: () => onCheckedChange(!checked),
    onChange: (event: Event) => onCheckedChange((event.target as HTMLInputElement).checked),
  });
}

const { OAuthAuthorizePage } = await import("../OAuthAuthorizePage");

afterAll(() => mock.restore());

function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function setupDom() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { value: { assign: mock() }, configurable: true });
  let browserWindow: Window;
  browserWindow = new Proxy(window, {
    get: (target, property) =>
      property === "top" || property === "self" ? browserWindow : Reflect.get(target, property),
  });
  Object.assign(globalThis, {
    document,
    window: browserWindow,
    HTMLElement: browserWindow.HTMLElement,
    HTMLInputElement: browserWindow.HTMLInputElement,
    Event: browserWindow.Event,
    MouseEvent: browserWindow.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root") as unknown as HTMLElement;
  return { root: createRoot(container), container, window: browserWindow };
}

async function renderPage(url = "/oauth/authorize?client_id=client-1") {
  const dom = setupDom();
  await act(async () => {
    dom.root.render(
      <MemoryRouter
        initialEntries={[{ pathname: url.split("?")[0], search: url.includes("?") ? `?${url.split("?")[1]}` : "" }]}
      >
        <OAuthAuthorizePage />
        <Probe />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return dom;
}

beforeEach(() => {
  auth.user = { id: "user-1", email: "person@example.test" };
  auth.isLoading = false;
  auth.logout.mockClear();
  auth.checkSession.mockClear();
  contextResult = { ...context, scopes: [...context.scopes] };
  consentResult = { redirectTo: "https://client.example/callback?code=code-1&state=state-1" };
  contextCalls.length = 0;
  consentCalls.length = 0;
});

describe("OAuthAuthorizePage", () => {
  test("loads while auth and context are pending", async () => {
    auth.isLoading = true;
    const dom = await renderPage();
    expect(dom.container.querySelector("[data-testid=skeleton]")).not.toBeNull();
  });

  test("logged-out users go to login with the exact encoded request", async () => {
    auth.user = null;
    const dom = await renderPage("/oauth/authorize?client_id=client-1&state=s");
    expect(dom.container.querySelector("[data-testid=location]")?.textContent).toBe(
      "/login?returnTo=%2Foauth%2Fauthorize%3Fclient_id%3Dclient-1%26state%3Ds",
    );
    expect(contextCalls).toHaveLength(0);
  });

  test("renders read-only requests without a checkbox", async () => {
    contextResult = { ...context, scopes: ["read"] };
    const dom = await renderPage();
    expect(dom.container.textContent).toContain("This will let it:");
    expect(dom.container.textContent).toContain("See your projects, files and chats");
    expect(dom.container.textContent).not.toContain("Allow starting chats");
    expect(dom.container.querySelector("input[type=checkbox]")).toBeNull();
  });

  test("an Awesomic instance request shows the instance grant and approves exactly the instance pair", async () => {
    contextResult = { ...context, clientName: "Awesomic Studio (localhost)", scopes: ["instance", "content:read"] };
    const dom = await renderPage();
    expect(dom.container.textContent).toContain("Link this Studio to your Awesomic team");
    expect(dom.container.textContent).not.toContain("See your projects, files and chats");
    expect(dom.container.querySelector("input[type=checkbox]")).toBeNull();
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    await act(async () => {
      approve?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(consentCalls).toEqual([{ nonce: "nonce-1", approved: true, scopes: ["instance", "content:read"] }]);
  });

  test("approves chat by default, forwards nonce, and can be unticked to read only", async () => {
    const dom = await renderPage();
    const checkbox = dom.container.querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    await act(async () => {
      toggleChat?.(false);
      await Promise.resolve();
    });
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    await act(async () => {
      approve?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(consentCalls).toEqual([{ nonce: "nonce-1", approved: true, scopes: ["read"] }]);
  });

  test("cancel denies, switch account logs out, and safe host/name copy is shown", async () => {
    contextResult = { ...context, clientName: "x".repeat(41), redirectUri: "http://127.0.0.1:33418/callback" };
    const dom = await renderPage();
    expect(dom.container.textContent).toContain(`${"x".repeat(40)}…`);
    expect(dom.container.textContent).toContain("this computer (127.0.0.1:33418)");
    expect(dom.container.textContent).toContain("Signed in as person@example.test · Not you? Switch account");
    const cancel = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Cancel");
    await act(async () => {
      cancel?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(consentCalls).toEqual([{ nonce: "nonce-1", approved: false, scopes: ["read", "chat"] }]);
    dom.root.unmount();
    const switchDom = await renderPage();
    const switchButton = [...switchDom.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Switch account",
    );
    await act(async () => {
      switchButton?.dispatchEvent(new switchDom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(auth.logout).toHaveBeenCalledTimes(1);
  });

  test("labels localhost and IPv6 loopback as this computer", async () => {
    contextResult = { ...context, redirectUri: "http://localhost:3000/callback" };
    let dom = await renderPage();
    expect(dom.container.textContent).toContain("this computer (localhost:3000)");
    dom.root.unmount();
    contextResult = { ...context, redirectUri: "http://[::1]:3000/callback" };
    dom = await renderPage();
    expect(dom.container.textContent).toContain("this computer ([::1]:3000)");
  });

  test("clears the stale session before redirecting after an authorize 401", async () => {
    contextResult = new ApiError({ status: 401, body: {} });
    const dom = await renderPage();
    expect(auth.checkSession).toHaveBeenCalledTimes(1);
    expect((dom.window.location.assign as ReturnType<typeof mock>).mock.calls).toEqual([
      ["/login?returnTo=%2Foauth%2Fauthorize%3Fclient_id%3Dclient-1"],
    ]);
  });

  test("submitting disables controls and a second click does not POST twice", async () => {
    let resolveConsent!: (value: unknown) => void;
    consentResult = new Promise((resolve) => {
      resolveConsent = resolve;
    });
    const dom = await renderPage();
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    if (!approve) throw new Error("Approve button missing");
    await act(async () => {
      approve.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      approve.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    });
    expect(consentCalls).toHaveLength(1);
    expect(approve.disabled).toBe(true);
    resolveConsent({ redirectTo: "https://client.example/callback?code=ok" });
  });

  test("uses the response redirect only after origin and pathname validation", async () => {
    const dom = await renderPage();
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    if (!approve) throw new Error("Approve button missing");
    await act(async () => {
      approve.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect((dom.window.location.assign as ReturnType<typeof mock>).mock.calls).toEqual([
      ["https://client.example/callback?code=code-1&state=state-1"],
    ]);
  });

  test("hands an authorization code back to Cursor's registered private-use callback", async () => {
    contextResult = { ...context, redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback" };
    consentResult = { redirectTo: "cursor://anysphere.cursor-mcp/oauth/callback?code=code-1&state=state-1" };
    const dom = await renderPage();
    // An app link's host is attacker-chosen, so the consent page names the whole link.
    expect(dom.container.textContent).toContain(
      "Sends you back to the app link cursor://anysphere.cursor-mcp/oauth/callback",
    );
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    await act(async () => {
      approve?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect((dom.window.location.assign as ReturnType<typeof mock>).mock.calls).toEqual([
      ["cursor://anysphere.cursor-mcp/oauth/callback?code=code-1&state=state-1"],
    ]);
  });

  test("rejects a consent response sent to a different private-use callback", async () => {
    contextResult = { ...context, redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback" };
    consentResult = { redirectTo: "other-app://attacker/oauth/callback?code=wrong" };
    const dom = await renderPage();
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    await act(async () => {
      approve?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect((dom.window.location.assign as ReturnType<typeof mock>).mock.calls).toEqual([]);
    expect(dom.container.textContent).toContain("We can't connect this app");
  });

  test("shows the untrusted-app screen when the consent redirect does not match", async () => {
    consentResult = { redirectTo: "https://evil.example/callback?code=wrong" };
    const dom = await renderPage();
    const approve = [...dom.container.querySelectorAll("button")].find((button) => button.textContent === "Approve");
    await act(async () => {
      approve?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain("We can't connect this app");
    expect(dom.container.textContent).not.toContain("Try again");
  });

  test("shows invalid, expired, and transient errors with the right recovery", async () => {
    contextResult = new ApiError({ status: 400, body: { error: "invalid_request" } });
    let dom = await renderPage();
    expect(dom.container.textContent).toContain("We can't connect this app");
    contextResult = new ApiError({ status: 403, body: { error_description: "consent expired" } });
    dom = await renderPage();
    expect(dom.container.textContent).toContain("This approval request expired");
    contextResult = new Error("network down");
    dom = await renderPage();
    expect(dom.container.textContent).toContain("Something went wrong");
    expect(dom.container.textContent).toContain("Try again");
  });

  test("does not fetch inside a frame", async () => {
    const dom = setupDom();
    Object.defineProperty(globalThis, "window", {
      value: new Proxy(dom.window, {
        get: (target, property) => (property === "top" ? {} : Reflect.get(target, property)),
      }),
      configurable: true,
    });
    await act(async () => {
      dom.root.render(
        <MemoryRouter initialEntries={["/oauth/authorize?client_id=client-1"]}>
          <OAuthAuthorizePage />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(contextCalls).toHaveLength(0);
  });

  test("renders client names as text and keeps the chat description attached to its checkbox", async () => {
    contextResult = { ...context, clientName: "<img src=x onerror=alert(1)>" };
    const dom = await renderPage();
    expect(dom.container.querySelector("img[src=x]")).toBeNull();
    expect(dom.container.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(dom.container.querySelector("input[aria-describedby=chat-permission-description]")).not.toBeNull();
  });
});
