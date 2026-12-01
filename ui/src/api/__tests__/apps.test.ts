import { afterEach, describe, expect, mock, test } from "bun:test";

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

const api: typeof import("../apps") = await import(`../apps.ts?fresh=${Date.now()}-${Math.random()}`);
const { ApiError }: typeof import("../client") = await import("../client");

interface Capture {
  url: string;
  method: string;
  body: string | null;
}

function mockJson(json: unknown, status = 200): Capture[] {
  const captures: Capture[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
    return Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify(json), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }) as unknown as typeof fetch;
  return captures;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  storage.clear();
});

/** Wire shapes exactly as the server lane sends them (snake_case). */
const WIRE_GMAIL = {
  toolkit: "gmail",
  name: "Gmail",
  description: "Read, search and send email.",
  logo_url: "https://logos.composio.dev/api/gmail",
  categories: ["Communication"],
  trust: "verified",
  connect_kind: "oauth",
  sign_in_label: "Sign in with Google",
  capabilities: [{ label: "Read and search your email" }, { label: "Send email" }],
  spends_money: false,
};

const WIRE_CATALOG = {
  enabled: true,
  verified: [WIRE_GMAIL],
  presets: [
    {
      id: "google_workspace",
      name: "Google Workspace",
      description: "5 sign-ins",
      toolkits: ["gmail", "googlecalendar"],
    },
  ],
  coming_soon: [{ toolkit: "x", name: "X", logo_url: "https://logos.composio.dev/api/x", reason: "Needs approval" }],
  connection_price_note: null,
  ios_handoff_available: false,
};

const WIRE_CONNECTION = {
  id: "11111111-1111-4111-8111-111111111111",
  toolkit: "gmail",
  name: "Gmail",
  logo_url: "https://logos.composio.dev/api/gmail",
  trust: "verified",
  account_label: "ada@example.com",
  status: "active",
  enabled: true,
  created_at: "2026-10-09T10:00:00.000Z",
  last_used_at: null,
};

describe("apps catalog", () => {
  test("parses the enabled catalog into camelCase", async () => {
    const captures = mockJson(WIRE_CATALOG);
    const catalog = await api.getAppsCatalog();

    expect(captures[0]?.url).toEndWith("/apps/catalog");
    if (!catalog.enabled) throw new Error("expected an enabled catalog");
    expect(catalog.verified[0]).toMatchObject({
      logoUrl: "https://logos.composio.dev/api/gmail",
      connectKind: "oauth",
      signInLabel: "Sign in with Google",
      spendsMoney: false,
    });
    expect(catalog.verified[0]?.capabilities[1]).toEqual({ label: "Send email" });
    expect(catalog.comingSoon[0]?.logoUrl).toBe("https://logos.composio.dev/api/x");
    expect(catalog.connectionPriceNote).toBeNull();
    expect(catalog.iosHandoffAvailable).toBe(false);
  });

  test("use_cases parse to useCases, and an older server without them parses to []", async () => {
    const useCases = ["Summarize unread email from today", "Draft a reply to Anna's thread"];
    mockJson({ ...WIRE_CATALOG, verified: [{ ...WIRE_GMAIL, use_cases: useCases }], apps: [WIRE_GMAIL] });
    const catalog = await api.getAppsCatalog();
    if (!catalog.enabled) throw new Error("expected an enabled catalog");
    expect(catalog.verified[0]?.useCases).toEqual(useCases);
    expect(catalog.apps[0]?.useCases).toEqual([]);
  });

  test("a server without Composio answers enabled:false and nothing else is required", async () => {
    mockJson({ enabled: false });
    expect(await api.getAppsCatalog()).toEqual({ enabled: false });
  });

  test("an unknown trust level fails the parse instead of rendering", async () => {
    mockJson({ ...WIRE_CATALOG, verified: [{ ...WIRE_GMAIL, trust: "certified" }] });
    const error = await api.getAppsCatalog().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as InstanceType<typeof ApiError>).kind).toBe("schema_mismatch");
  });

  test("an enabled catalog without ios_handoff_available fails closed", async () => {
    const { ios_handoff_available: _omitted, ...withoutField } = WIRE_CATALOG;
    mockJson(withoutField);
    const error = await api.getAppsCatalog().catch((e: unknown) => e);
    expect((error as InstanceType<typeof ApiError>).kind).toBe("schema_mismatch");
  });

  test("All apps: sends the filters snake_case and reads the page, total and cursor", async () => {
    const captures = mockJson({
      ...WIRE_CATALOG,
      categories: ["Communication", "More"],
      apps: [{ ...WIRE_GMAIL, toolkit: "stripe", name: "Stripe", trust: "beta", connect_kind: "api_key" }],
      total: 1210,
      next_cursor: "50",
    });
    const catalog = await api.getAppsCatalog({
      q: "  stripe ",
      category: "Finance",
      connectKind: "api_key",
      cursor: "50",
    });
    expect(new URL(captures[0]?.url ?? "", "http://x").searchParams.toString()).toBe(
      "q=stripe&category=Finance&connect_kind=api_key&cursor=50",
    );
    if (!catalog.enabled) throw new Error("expected an enabled catalog");
    expect(catalog.apps[0]).toMatchObject({ toolkit: "stripe", trust: "beta", connectKind: "api_key" });
    expect([catalog.total, catalog.nextCursor, catalog.categories]).toEqual([1210, "50", ["Communication", "More"]]);
  });

  test("an older server without All apps fields still parses, with an empty grid", async () => {
    mockJson(WIRE_CATALOG);
    const catalog = await api.getAppsCatalog();
    if (!catalog.enabled) throw new Error("expected an enabled catalog");
    expect([catalog.apps, catalog.total, catalog.nextCursor, catalog.categories]).toEqual([[], 0, null, []]);
  });

  test("an unknown connect kind fails closed", async () => {
    mockJson({ ...WIRE_CATALOG, verified: [{ ...WIRE_GMAIL, connect_kind: "magic_link" }] });
    const error = await api.getAppsCatalog().catch((e: unknown) => e);
    expect((error as InstanceType<typeof ApiError>).kind).toBe("schema_mismatch");
  });
});

describe("apps connections", () => {
  test("parses connections and unfinished chains into camelCase", async () => {
    mockJson({ connections: [WIRE_CONNECTION], unfinished: [{ toolkit: "slack", name: "Slack" }] });
    const result = await api.listAppConnections();

    expect(result.connections[0]).toEqual({
      id: WIRE_CONNECTION.id,
      toolkit: "gmail",
      name: "Gmail",
      logoUrl: "https://logos.composio.dev/api/gmail",
      trust: "verified",
      accountLabel: "ada@example.com",
      status: "active",
      enabled: true,
      createdAt: "2026-10-09T10:00:00.000Z",
      lastUsedAt: null,
    });
    expect(result.unfinished).toEqual([{ toolkit: "slack", name: "Slack" }]);
  });

  test("an unknown connection status fails closed", async () => {
    mockJson({ connections: [{ ...WIRE_CONNECTION, status: "suspended" }], unfinished: [] });
    const error = await api.listAppConnections().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as InstanceType<typeof ApiError>).kind).toBe("schema_mismatch");
  });

  test("every contract status parses", async () => {
    for (const status of api.APP_CONNECTION_STATUSES) {
      mockJson({ connections: [{ ...WIRE_CONNECTION, status }], unfinished: [] });
      expect((await api.listAppConnections()).connections[0]?.status).toBe(status);
    }
  });

  test("start sends snake_case toolkits + return_to and reads the hand-off", async () => {
    const captures = mockJson(
      { queue_id: "q-1", first_url: "https://studio.test/api/apps/connections/go?handoff=h", open_externally: false },
      201,
    );
    const started = await api.startAppConnections(["gmail", "slack"], "/apps");

    expect(captures[0]?.method).toBe("POST");
    expect(captures[0]?.url).toEndWith("/apps/connections/start");
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({ toolkits: ["gmail", "slack"], return_to: "/apps" });
    expect(started).toEqual({
      queueId: "q-1",
      firstUrl: "https://studio.test/api/apps/connections/go?handoff=h",
      openExternally: false,
      confirmCode: null,
    });
  });

  test("start reads the confirmation code of a hand-off to another browser", async () => {
    mockJson(
      {
        queue_id: "q-2",
        first_url: "https://connect.test/api/apps/connections/go?handoff=h",
        open_externally: true,
        confirm_code: "042917",
      },
      201,
    );
    const started = await api.startAppConnections(["gmail"], "/apps");
    expect(started.openExternally).toBe(true);
    expect(started.confirmCode).toBe("042917");
  });

  test("disconnect deletes the connection", async () => {
    const captures = mockJson(null, 204);
    await api.disconnectApp(WIRE_CONNECTION.id);
    expect(captures[0]?.method).toBe("DELETE");
    expect(captures[0]?.url).toEndWith(`/apps/connections/${WIRE_CONNECTION.id}`);
  });

  test("sets an app scope through the server's wrapped response", async () => {
    const captures = mockJson({
      scope: {
        id: "scope-id",
        toolkit: "gmail",
        scope_type: "project",
        scope_id: "project-id",
      },
    });

    const scope = await api.setAppScope({ toolkit: "gmail", scopeType: "project", scopeId: "project-id" });

    expect(captures[0]?.method).toBe("PUT");
    expect(captures[0]?.url).toEndWith("/apps/scopes");
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({
      toolkit: "gmail",
      scope_type: "project",
      scope_id: "project-id",
    });
    expect(scope).toEqual({ id: "scope-id", toolkit: "gmail", scopeType: "project", scopeId: "project-id" });
  });

  test("activity exposes only an authorized chat id", async () => {
    const taskId = "22222222-2222-4222-8222-222222222222";
    mockJson({
      items: [
        {
          at: "2026-10-16T10:00:00.000Z",
          tool_slug: "GMAIL_SEND_EMAIL",
          status: "ok",
          error_code: null,
          duration_ms: 19,
          session_id: "33333333-3333-4333-8333-333333333333",
          project_id: null,
          task_id: taskId,
        },
      ],
    });

    expect((await api.getAppActivity(WIRE_CONNECTION.id)).items[0]?.taskId).toBe(taskId);
  });

  test("activity accepts a missing duration for failed requests", async () => {
    mockJson({
      items: [
        {
          at: "2026-10-16T10:00:00.000Z",
          tool_slug: "GMAIL_SEND_EMAIL",
          status: "failed",
          error_code: "provider_error",
          duration_ms: null,
          session_id: null,
          project_id: null,
          task_id: null,
        },
      ],
    });

    expect((await api.getAppActivity(WIRE_CONNECTION.id)).items[0]?.durationMs).toBeNull();
  });
});

describe("asking for an app", () => {
  test("posts what the person searched to the interest endpoint", async () => {
    const captures = mockJson({ toolkit: "my_crm", count: 1, asked: true });
    expect(await api.askForApp("My CRM")).toEqual({ toolkit: "my_crm", count: 1, asked: true });
    expect(captures[0]).toMatchObject({ method: "POST" });
    expect(captures[0]?.url).toEndWith("/apps/interest");
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({ toolkit: "My CRM" });
  });
});

describe("describeStartAppsError", () => {
  test("names each contract error code in plain words", () => {
    const copy = (code: string, status = 400) =>
      api.describeStartAppsError(new ApiError({ status, body: { error: code } }));
    expect(copy("too_many")).toBe("You can connect up to 10 apps at a time.");
    expect(copy("rate_limited", 429)).toContain("Too many sign-ins");
    expect(copy("unknown_toolkit")).toContain("no longer available");
    expect(copy("not_connectable")).toContain("can't be connected");
    expect(copy("bad_return_to")).toContain("Refresh");
  });

  test("falls back to the error's own message", () => {
    expect(api.describeStartAppsError(new Error("offline"))).toBe("offline");
    expect(api.describeStartAppsError("weird")).toBe("Couldn't start sign-in. Try again.");
  });
});

describe("app logo sources", () => {
  test("a Studio logo path resolves against the API base, so a shell on another origin still loads it", async () => {
    const { API_BASE }: typeof import("../client") = await import("../client");
    expect(api.resolveAppLogoUrl("/apps/logos/gmail")).toBe(`${API_BASE}/apps/logos/gmail`);
    // A protocol-relative URL is not a Studio path and is left alone.
    expect(api.resolveAppLogoUrl("//cdn.example/x.svg")).toBe("//cdn.example/x.svg");
  });
});
