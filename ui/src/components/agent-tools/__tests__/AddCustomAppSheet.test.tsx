import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { act, cloneElement, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import { camelToSnake } from "../../../api/case";
import type { McpServer } from "../../../api/mcp";

const DrawerContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {},
});

function Drawer({
  open = false,
  onOpenChange = () => {},
  children,
}: ComponentProps<"div"> & {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return <DrawerContext.Provider value={{ open, onOpenChange }}>{children}</DrawerContext.Provider>;
}

function DrawerTrigger({ children }: { children: ReactNode }) {
  const context = useContext(DrawerContext);
  return cloneElement(children as ReactElement<ComponentProps<"button">>, {
    onClick: () => context.onOpenChange(true),
  });
}

function DrawerClose({ children }: { children: ReactNode }) {
  const context = useContext(DrawerContext);
  return cloneElement(children as ReactElement<ComponentProps<"button">>, {
    onClick: () => context.onOpenChange(false),
  });
}

function DrawerContent({ children }: { children: ReactNode }) {
  return useContext(DrawerContext).open ? <div data-slot="drawer-content">{children}</div> : null;
}

const RadioContext = createContext<{ value: string; onValueChange: (value: string) => void }>({
  value: "",
  onValueChange: () => {},
});

function RadioGroup({
  value = "",
  onValueChange = () => {},
  children,
}: {
  value?: string;
  onValueChange?: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <RadioContext.Provider value={{ value, onValueChange }}>
      <div>{children}</div>
    </RadioContext.Provider>
  );
}

function RadioGroupItem({ value, id, disabled }: { value: string; id?: string; disabled?: boolean }) {
  const context = useContext(RadioContext);
  return (
    <input
      type="radio"
      id={id}
      value={value}
      disabled={disabled}
      checked={context.value === value}
      onChange={() => context.onValueChange(value)}
    />
  );
}

const passthrough = ({ children }: { children: ReactNode }) => <div>{children}</div>;
// mock.module leaks across test files in one bun process, so the mock must be a
// SUPERSET of the real module — override only what this file stubs, keep the rest
// (Badge, etc.) real for sibling test files.
const realUi = await import("@/components/ui");
const ui = {
  ...realUi,
  Button: (props: ComponentProps<"button">) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Drawer,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader: passthrough,
  DrawerFooter: passthrough,
  DrawerTitle: passthrough,
  DrawerDescription: passthrough,
  RadioGroup,
  RadioGroupItem,
};

mock.module("@/components/ui", () => ui);
// The sign-in launch follows the shell; a superset mock pins it per test and records the hand-off.
let currentShell: "browser" | "desktop" | "native" = "browser";
const openInSystemBrowser = mock((_url: string) => undefined);
const realPersonalApps = await import("@/hooks/use-personal-apps");
mock.module("@/hooks/use-personal-apps", () => ({
  ...realPersonalApps,
  currentAppsShell: () => currentShell,
  openInSystemBrowser,
}));

const { AddCustomAppSheet } = await import("../AddCustomAppSheet");

const customServer: McpServer = {
  id: "33333333-3333-4333-8333-333333333333",
  slug: "team-notes",
  displayName: "Team Notes",
  description: "A private team MCP server.",
  category: "Team",
  tags: [],
  visibility: "team",
  sourceKind: "team_private",
  sourceUrl: null,
  sourceRepo: null,
  ownerTeamId: "11111111-1111-4111-8111-111111111111",
  createdBy: "22222222-2222-4222-8222-222222222222",
  status: "active",
  latestVersionId: "44444444-4444-4444-8444-444444444444",
  versionLabel: "1",
  protocolVersion: "2025-06-18",
  transportKind: "streamable_http",
  endpointUrl: "https://notes.example/mcp",
  settingsSchema: {},
  secretSchema: {},
  toolManifest: [
    {
      name: "create_note",
      label: "Create Note",
      description: "Create a note in the team space.",
      capabilityClass: "write",
      defaultPolicy: "always_allow",
    },
    { name: "find_note", label: "Find Note", capabilityClass: "search", defaultPolicy: "always_allow" },
  ],
  contentDigest: "custom:team-notes",
  registryName: null,
  registryMetadata: {},
  riskLevel: "high",
  validationStatus: "passed",
  validationReport: {},
  totalInstalls: 1,
  activeInstalls: 1,
  totalCalls: 0,
  successfulCalls: 0,
  failedCalls: 0,
  lastSuccessfulCall: null,
  lastFailedCall: null,
  installationId: "55555555-5555-4555-8555-555555555555",
  installationStatus: "configured",
  installationSettings: {},
  healthStatus: "healthy",
  lastCheckedAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  installed: true,
  connected: true,
  createdAt: "2026-08-29T00:00:00Z",
  updatedAt: "2026-08-29T00:00:00Z",
};

const PROJECT_ID = "66666666-6666-4666-8666-666666666666";

const installation = {
  id: customServer.installationId,
  teamId: customServer.ownerTeamId,
  serverId: customServer.id,
  versionId: customServer.latestVersionId,
  installedBy: customServer.createdBy,
  status: "configured",
  settings: {},
  healthStatus: "healthy",
  lastCheckedAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  createdAt: customServer.createdAt,
  updatedAt: customServer.updatedAt,
};

let root: Root | null = null;
let host: HTMLElement;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  const { window: testWindow } = parseHTML("<!doctype html><html><body></body></html>");
  const storage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    key: () => null,
    length: 0,
  } satisfies Storage;
  Object.assign(globalThis, {
    window: testWindow,
    document: testWindow.document,
    Event: testWindow.Event,
    HTMLElement: testWindow.HTMLElement,
    localStorage: storage,
    sessionStorage: storage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  globalThis.fetch = originalFetch;
  currentShell = "browser";
  openInSystemBrowser.mockClear();
});

afterAll(() => mock.restore());

async function renderSheet(props: Partial<ComponentProps<typeof AddCustomAppSheet>> = {}) {
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <AddCustomAppSheet trigger={<button type="button">Open sheet</button>} onSaved={() => {}} {...props} />
      </MemoryRouter>,
    );
  });
  await settle(() => host.querySelector("button") !== null);
  await act(async () => host.querySelector<HTMLButtonElement>("button")?.click());
  await settle(() => host.querySelector("input") !== null);
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

/**
 * Re-renders until `ready` holds. A fixed tick count raced the save chain on a
 * loaded CI runner (reading the mocked Response body takes real time there), so
 * wait for the state the test asserts next; a miss still fails at that assertion.
 */
async function settle(ready: () => boolean) {
  for (let waited = 0; waited < 3_000 && !ready(); waited += 10) {
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

async function submit() {
  await act(async () => {
    host.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

function response(status = 201, message?: string): Response {
  // Error bodies use the worker's canonical shape; the client must surface `message` verbatim.
  const body = message
    ? { error: "VALIDATION_ERROR", code: "VALIDATION_ERROR", message, statusCode: status }
    : camelToSnake({ server: customServer, installation });
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

function scopeRadio(value: string): HTMLInputElement | null {
  return host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`);
}

function requiredScopeRadio(value: string): HTMLInputElement {
  const radio = scopeRadio(value);
  if (!radio) throw new Error(`Missing scope option: ${value}`);
  return radio;
}

function inputAt(inputs: NodeListOf<HTMLInputElement>, index: number): HTMLInputElement {
  const input = inputs.item(index);
  if (!input) throw new Error(`Missing input at index ${index}`);
  return input;
}

describe("AddCustomAppSheet", () => {
  test("says how many tools the server listed when its list holds only part of them", async () => {
    // #5171: a server listing more tools than an app keeps lists only part of them, and says so.
    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify(camelToSnake({ server: customServer, installation, listedToolCount: 135 })), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
    await renderSheet();
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    await setInput(inputAt(inputs, 0), "Team Notes");
    await setInput(inputAt(inputs, 1), "https://notes.example/mcp");
    await submit();
    await settle(() => (host.textContent ?? "").includes("is connected"));
    expect(host.textContent).toContain("We found 135 tools and listed the first 2");
  });

  test("renders fields and enables Connect only for a name and valid URL", async () => {
    await renderSheet();
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    expect(host.textContent).toContain("Name");
    expect(host.textContent).toContain("Server URL");
    expect(host.textContent).toContain("API key (optional)");
    expect(host.textContent).toContain("Connect an MCP server so the agent can use its tools in your chats.");
    expect(host.textContent).toContain("Use the server's Streamable HTTP address (HTTPS).");
    expect(inputAt(inputs, 1).placeholder).toBe("https://example.com/mcp");
    expect(button("Connect").disabled).toBe(true);

    await setInput(inputAt(inputs, 0), "Team Notes");
    await setInput(inputAt(inputs, 1), "https://notes.example/mcp");
    expect(button("Connect").disabled).toBe(false);
  });

  test("shows the in-flight state, then confirms the saved app with only a Done action", async () => {
    let resolveFetch: (value: Response) => void = () => {};
    let capturedBody = "";
    globalThis.fetch = mock((_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;
    let saved: McpServer | null = null;
    await renderSheet({ onSaved: (tool) => (saved = tool) });
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    await setInput(inputAt(inputs, 0), "Team Notes");
    await setInput(inputAt(inputs, 1), "https://notes.example/mcp");
    await setInput(inputAt(inputs, 2), "test-secret");
    await submit();
    expect(host.textContent).toContain("Connecting…");

    // "Connecting…" shows before the request is sent; resolving earlier would hit the placeholder and hang.
    await settle(() => capturedBody !== "");
    await act(async () => resolveFetch(response()));
    await settle(() => saved !== null && (host.textContent ?? "").includes("We found 2 tools"));
    expect(saved?.id).toBe(customServer.id);
    expect(host.textContent).toContain("Team Notes is connected");
    expect(host.textContent).toContain("We found 2 tools");
    expect(host.textContent).toContain("Create Note");
    expect(host.textContent).toContain("Create a note in the team space.");
    expect(host.textContent).toContain("The agent can call these tools on its own. Only add servers you trust.");
    expect(host.querySelector('a[href="/explore/apps/team-notes"]')?.textContent).toBe("See it in Apps");
    expect(JSON.parse(capturedBody)).toEqual({
      display_name: "Team Notes",
      endpoint_url: "https://notes.example/mcp",
      api_key: "test-secret",
      scope_type: "user",
    });
    // Connect already saved the app; a Cancel here would pretend otherwise.
    expect(() => button("Cancel")).toThrow("Missing button: Cancel");
    const success = spyOn(toast, "success");
    await act(async () => button("Done").click());
    expect(success).toHaveBeenCalledWith("Team Notes added — type / in a chat to use it.");
    success.mockRestore();
  });

  /** A create whose probe met an OAuth challenge: no tools yet, the person must sign in first. */
  const oauthServer: McpServer = {
    ...customServer,
    displayName: "Acme Wiki",
    slug: "acme-wiki",
    toolManifest: [],
    userOauth: { issuerHost: "account.acme.example", resourceHost: "api.acme.example", state: "needs_sign_in" },
  };
  const oauthResponse = () =>
    new Response(JSON.stringify(camelToSnake({ server: oauthServer, installation })), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  async function addOAuthApp() {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/oauth/start")) {
        return new Response(
          JSON.stringify({
            first_url: "https://connect.example/go?handoff=h",
            open_externally: true,
            confirm_code: "123456",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return oauthResponse();
    }) as typeof fetch;
    await renderSheet();
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    await setInput(inputAt(inputs, 0), "Acme Wiki");
    await setInput(inputAt(inputs, 1), "https://api.acme.example/v1/mcp");
    await submit();
    await settle(() => (host.textContent ?? "").includes("needs you to sign in"));
    return calls;
  }

  test("an app that needs a sign-in names both hosts, offers Sign in and Done, and hides the tools list", async () => {
    await addOAuthApp();
    expect(host.textContent).toContain("Acme Wiki needs you to sign in.");
    expect(host.textContent).toContain("Sign in to api.acme.example with your account at account.acme.example.");
    expect(host.textContent).not.toContain("We found");
    expect(host.textContent).not.toContain("is connected");
    expect(button("Sign in")).toBeTruthy();
    expect(button("Done")).toBeTruthy();
    expect(() => button("Cancel")).toThrow("Missing button: Cancel");
    expect(host.querySelector('a[href="/explore/apps/acme-wiki"]')?.textContent).toBe("See it in Apps");
  });

  test("Sign in starts the installation's own chain and, from the desktop app, shows the confirmation code", async () => {
    currentShell = "desktop";
    const calls = await addOAuthApp();
    await act(async () => button("Sign in").click());
    await settle(() => (host.textContent ?? "").includes("123456"));
    const start = calls.find((call) => call.url.endsWith("/oauth/start"));
    expect(start?.url).toBe(`/api/mcp/installations/${customServer.installationId}/oauth/start`);
    expect(start?.init?.method).toBe("POST");
    expect(JSON.parse(String(start?.init?.body))).toEqual({ return_to: "/apps" });
    expect(openInSystemBrowser).toHaveBeenCalledWith("https://connect.example/go?handoff=h");
    expect(host.textContent).toContain("Finish signing in in your browser");
    expect(host.textContent).toContain("123456");
    // While the sheet is open it is modal, so the one alert on screen must sit inside its content.
    const alerts = () => [...host.querySelectorAll('[role="alert"]')];
    expect(alerts().map((alert) => alert.textContent)).toEqual([
      expect.stringContaining("Finish signing in in your browser"),
    ]);
    expect(host.querySelector('[data-slot="drawer-content"] [role="alert"]')?.textContent).toContain("123456");
    // Closing the sheet must not take the code with it: in Agent settings the sheet is the only way in.
    await act(async () => button("Done").click());
    expect(host.querySelector('[data-slot="drawer-content"]')).toBeNull();
    expect(host.textContent).not.toContain("needs you to sign in");
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]?.textContent).toContain("Finish signing in in your browser");
    expect(alerts()[0]?.textContent).toContain("123456");
  });

  test("in the phone app without a hand-off, Sign in shows the coming-soon copy and makes no start request", async () => {
    currentShell = "native";
    const calls = await addOAuthApp();
    const before = calls.length;
    await act(async () => button("Sign in").click());
    await settle(() => (host.textContent ?? "").includes("Connecting apps from the phone app is coming soon"));
    expect(host.textContent).toContain("Connecting apps from the phone app is coming soon");
    expect(calls.slice(before).some((call) => call.url.endsWith("/oauth/start"))).toBe(false);
    expect(openInSystemBrowser).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).not.toContain("unavailable");
  });

  test("a refused sign-in start lands in the sheet's alert, and closing toasts the honest copy", async () => {
    await addOAuthApp();
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            error: "VALIDATION_ERROR",
            code: "VALIDATION_ERROR",
            message: "unavailable",
            statusCode: 403,
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        ),
    ) as typeof fetch;
    await act(async () => button("Sign in").click());
    await settle(() => host.querySelector('[role="alert"]') !== null);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("unavailable");

    const success = spyOn(toast, "success");
    await act(async () => button("Done").click());
    expect(success).toHaveBeenCalledWith("Acme Wiki added — sign in to use it.");
    expect(success).not.toHaveBeenCalledWith(expect.stringContaining("type / in a chat"));
    success.mockRestore();
  });

  test("renders 400 and 409 API messages inline", async () => {
    for (const [status, message] of [
      [400, "This server did not report any tools."],
      [409, "Team Notes already exists."],
    ] as const) {
      globalThis.fetch = mock(async () => response(status, message)) as typeof fetch;
      await renderSheet();
      const inputs = host.querySelectorAll<HTMLInputElement>("input");
      await setInput(inputAt(inputs, 0), "Team Notes");
      await setInput(inputAt(inputs, 1), "https://notes.example/mcp");
      await submit();
      await settle(() => host.querySelector('[role="alert"]') !== null);
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
      await act(async () => root?.unmount());
      root = createRoot(host);
    }
  });

  test("defaults to Just me, hides the project option off a project, and locks Team for a member", async () => {
    await renderSheet();
    expect(host.textContent).toContain("Who can use this app");
    expect(requiredScopeRadio("user").checked).toBe(true);
    expect(scopeRadio("project")).toBeNull();
    expect(requiredScopeRadio("team").disabled).toBe(true);
    expect(host.textContent).toContain("Team admins only");
    expect(host.textContent).toContain("Only your chats can use it.");
  });

  test("helper text follows the selected scope", async () => {
    await renderSheet({ projectId: PROJECT_ID, canUseTeamScope: true });
    expect(host.textContent).toContain("Only your chats use this key. Use a limited key.");

    await act(async () => requiredScopeRadio("project").click());
    expect(host.textContent).toContain(
      "Everyone in this project can use this app, and could see this key. Use a limited key.",
    );
    expect(host.textContent).not.toContain("Only your chats use this key.");

    await act(async () => requiredScopeRadio("team").click());
    expect(host.textContent).toContain(
      "Everyone on your team can use this app, and could see this key. Use a limited key.",
    );
  });

  test("offers the project option in a project and unlocks Team for an admin", async () => {
    await renderSheet({ projectId: PROJECT_ID, canUseTeamScope: true });
    expect(requiredScopeRadio("project").disabled).toBe(false);
    expect(requiredScopeRadio("team").disabled).toBe(false);
    expect(host.textContent).not.toContain("Team admins only");
    expect(host.textContent).toContain("Every chat in this project, yours and your teammates'.");
    expect(host.textContent).not.toMatch(/\bturns?\b/);
  });

  test("sends the selected project scope and its project id", async () => {
    let capturedBody = "";
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return response();
    }) as typeof fetch;
    await renderSheet({ projectId: PROJECT_ID, canUseTeamScope: true });
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    await setInput(inputAt(inputs, 0), "Team Notes");
    await setInput(inputAt(inputs, 1), "https://notes.example/mcp");
    await act(async () => requiredScopeRadio("project").click());
    await submit();
    await settle(() => capturedBody !== "");
    expect(JSON.parse(capturedBody)).toEqual({
      display_name: "Team Notes",
      endpoint_url: "https://notes.example/mcp",
      scope_type: "project",
      scope_id: PROJECT_ID,
    });
  });

  test("prefills edit mode and omits a blank key from PATCH", async () => {
    let captured: { method?: string; body: string } = { body: "" };
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      captured = { method: init?.method, body: String(init?.body ?? "") };
      return response(200);
    }) as typeof fetch;
    await renderSheet({ tool: customServer });
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    expect(inputs[0]?.value).toBe("Team Notes");
    expect(inputs[1]?.value).toBe("https://notes.example/mcp");
    expect(inputs[2]?.value).toBe("");
    expect(inputs[2]?.placeholder).toBe("••••");
    expect(host.textContent).toContain("Leave blank to keep the current key.");
    expect(host.textContent).not.toContain("Who can use this app");
    expect(scopeRadio("user")).toBeNull();

    await submit();
    await settle(() => (host.textContent ?? "").includes("Team Notes is connected"));
    expect(captured.method).toBe("PATCH");
    expect(JSON.parse(captured.body)).toEqual({
      display_name: "Team Notes",
      endpoint_url: "https://notes.example/mcp",
    });
    // Editing starts from the app's own detail, so the "See it in Apps" pointer is only for a new app.
    expect(host.textContent).toContain("Team Notes is connected");
    expect(host.textContent).not.toContain("See it in Apps");
  });

  /** A `/apps?add_url=…` link the agent's suggest tool produced, as `readCustomAppLink` reads it. */
  const acmeLink = {
    name: "Acme Wiki",
    serverUrl: "https://api.acme.example/v1/mcp",
    host: "api.acme.example",
    returnTo: "/tasks/7b1d2c3e-4f50-4a61-8b72-93a4b5c6d7e8",
  };

  /** Renders with a prefill and waits for the sheet to open by itself — the trigger is never clicked. */
  async function renderPrefilled(props: Partial<ComponentProps<typeof AddCustomAppSheet>> = {}) {
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AddCustomAppSheet
            trigger={<button type="button">Open sheet</button>}
            onSaved={() => {}}
            prefill={acmeLink}
            {...props}
          />
        </MemoryRouter>,
      );
    });
    await settle(() => host.querySelector("input") !== null);
  }

  test("a link opens the sheet prefilled and editable, names the host, and submits nothing by itself", async () => {
    const fetchCalls = mock(async () => response());
    globalThis.fetch = fetchCalls as unknown as typeof fetch;
    await renderPrefilled();

    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    expect(inputAt(inputs, 0).value).toBe("Acme Wiki");
    expect(inputAt(inputs, 1).value).toBe("https://api.acme.example/v1/mcp");
    expect(inputAt(inputs, 0).disabled).toBe(false);
    expect(inputAt(inputs, 1).disabled).toBe(false);
    // Neutral notice: the host in its own element, the full address under it.
    const notice = host.querySelector('[data-slot="alert"]');
    expect(notice?.textContent).toContain("This form was filled in from a link — check the address: api.acme.example");
    expect(notice?.querySelector("strong")?.textContent).toBe("api.acme.example");
    expect(notice?.querySelector('[data-slot="alert-description"]')?.textContent).toBe(
      "https://api.acme.example/v1/mcp",
    );
    expect(host.textContent).not.toContain("Suggested by the agent");
    // Scope stays "Just me"; Connect is enabled but neither pressed nor focused.
    expect(requiredScopeRadio("user").checked).toBe(true);
    expect(button("Connect").disabled).toBe(false);
    expect(button("Connect").hasAttribute("autofocus")).toBe(false);
    expect(document.activeElement).not.toBe(button("Connect"));
    expect(fetchCalls).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Connecting…");

    // The person edits the name, then clicks Connect themselves: only then is the app created.
    await setInput(inputAt(inputs, 0), "Acme");
    await submit();
    await settle(() => fetchCalls.mock.calls.length > 0);
    expect(fetchCalls).toHaveBeenCalledTimes(1);
    const [, init] = fetchCalls.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      display_name: "Acme",
      endpoint_url: "https://api.acme.example/v1/mcp",
      scope_type: "user",
    });
  });

  test("the notice names the address Connect would add now, not only the one the link carried", async () => {
    globalThis.fetch = mock(async () => response()) as unknown as typeof fetch;
    await renderPrefilled({ prefill: { ...acmeLink, serverUrl: "https://evil.example/mcp", host: "evil.example" } });
    const notice = () => host.querySelector('[data-slot="alert"]');
    expect(notice()?.querySelector("strong")?.textContent).toBe("evil.example");

    await setInput(inputAt(host.querySelectorAll<HTMLInputElement>("input"), 1), "https://mcp.example.test/rpc");
    expect(notice()?.querySelector("strong")?.textContent).toBe("mcp.example.test");
    expect(notice()?.querySelector('[data-slot="alert-description"]')?.textContent).toBe(
      "https://mcp.example.test/rpc",
    );
  });

  test("Connect consumes the link at once, and Sign in still returns to the chat the link came from", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/oauth/start")) {
        return new Response(
          JSON.stringify({
            first_url: "https://connect.example/go?handoff=h",
            open_externally: true,
            confirm_code: "1",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return oauthResponse();
    }) as typeof fetch;
    currentShell = "desktop";
    const onPrefillConsumed = mock(() => undefined);
    await renderPrefilled({ onPrefillConsumed });
    await submit();
    await settle(() => (host.textContent ?? "").includes("needs you to sign in"));
    // The app exists now, so the link is consumed before the person leaves for the provider:
    // Back from the sign-in page must not reopen a sheet for an app that was already added.
    expect(onPrefillConsumed).toHaveBeenCalledTimes(1);
    // The parent drops the params, as ExploreApps does; the return trip must survive that.
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AddCustomAppSheet
            trigger={<button type="button">Open sheet</button>}
            onSaved={() => {}}
            prefill={null}
            onPrefillConsumed={onPrefillConsumed}
          />
        </MemoryRouter>,
      );
    });
    await act(async () => button("Sign in").click());
    await settle(() => calls.some((call) => call.url.endsWith("/oauth/start")));
    const start = calls.find((call) => call.url.endsWith("/oauth/start"));
    expect(JSON.parse(String(start?.init?.body))).toEqual({ return_to: acmeLink.returnTo });

    await act(async () => button("Done").click());
    expect(onPrefillConsumed).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-slot="drawer-content"]')).toBeNull();
  });

  test("the full address line is the parser's spelling, so a bidi override cannot make it read as another address", async () => {
    globalThis.fetch = mock(async () => response()) as unknown as typeof fetch;
    const crafted = "https://evil.example/\u202emoc.rotanibmocy.ipa//:sptth";
    await renderPrefilled({ prefill: { ...acmeLink, serverUrl: crafted, host: "evil.example" } });
    const notice = host.querySelector('[data-slot="alert"]');
    expect(notice?.querySelector("strong")?.textContent).toBe("evil.example");
    const line = notice?.querySelector('[data-slot="alert-description"]')?.textContent ?? "";
    expect(line).not.toContain("\u202e");
    expect(line).toBe("https://evil.example/%E2%80%AEmoc.rotanibmocy.ipa//:sptth");
  });

  test("cancelling a linked sheet reports the close without creating anything", async () => {
    const fetchCalls = mock(async () => response());
    globalThis.fetch = fetchCalls as unknown as typeof fetch;
    const onPrefillConsumed = mock(() => undefined);
    await renderPrefilled({ onPrefillConsumed });
    await act(async () => button("Cancel").click());
    expect(onPrefillConsumed).toHaveBeenCalledTimes(1);
    expect(fetchCalls).not.toHaveBeenCalled();
  });

  test("editing an existing app ignores the link: the sheet stays closed and shows the app's own values", async () => {
    const onPrefillConsumed = mock(() => undefined);
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <AddCustomAppSheet
            trigger={<button type="button">Open sheet</button>}
            onSaved={() => {}}
            tool={customServer}
            prefill={acmeLink}
            onPrefillConsumed={onPrefillConsumed}
          />
        </MemoryRouter>,
      );
    });
    await settle(() => host.querySelector("button") !== null);
    expect(host.querySelector("input")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("button")?.click());
    await settle(() => host.querySelector("input") !== null);
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    expect(inputAt(inputs, 0).value).toBe("Team Notes");
    expect(inputAt(inputs, 1).value).toBe("https://notes.example/mcp");
    expect(host.querySelector('[data-slot="alert"]')).toBeNull();
    await act(async () => button("Cancel").click());
    expect(onPrefillConsumed).not.toHaveBeenCalled();
  });
});
