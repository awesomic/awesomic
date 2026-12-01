import { describe, expect, test } from "bun:test";
import { ComposioError, createComposioClient } from "./composio-client.ts";

type Call = { url: string; method: string; headers: Headers; body: string | null };

function stubFetch(responses: Array<Response | (() => Response)>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    });
    const next = responses.shift();
    if (!next) throw new Error("no stubbed response left");
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const ACCOUNT = {
  id: "ca_1",
  user_id: "studio_user_7d0e7c52-31a8-4f63-9d41-0d5c6c1f4f10",
  status: "ACTIVE",
  toolkit: { slug: "gmail" },
  auth_config: { id: "ac_1", auth_scheme: "OAUTH2", is_composio_managed: true, is_disabled: false },
  alias: null,
  state: { authScheme: "OAUTH2", val: { status: "ACTIVE", displayName: "roman@example.test" } },
};

function client(responses: Array<Response | (() => Response)>, sleeps: number[] = []) {
  const stub = stubFetch(responses);
  return {
    ...stub,
    client: createComposioClient({
      apiKey: "test-composio-key",
      baseUrl: "https://composio.test/",
      fetchImpl: stub.fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
  };
}

describe("Composio client", () => {
  test("sends the project key header to the v3.1 path and parses a connected account", async () => {
    const { client: c, calls } = client([json(ACCOUNT)]);
    const account = await c.getConnectedAccount("ca_1");
    expect(calls[0]?.url).toBe("https://composio.test/api/v3.1/connected_accounts/ca_1");
    expect(calls[0]?.headers.get("x-api-key")).toBe("test-composio-key");
    expect(account).toEqual({
      id: "ca_1",
      userId: ACCOUNT.user_id,
      status: "ACTIVE",
      toolkitSlug: "gmail",
      authConfigId: "ac_1",
      label: "roman@example.test",
    });
  });

  test("refuses connected accounts with missing nested identity fields", async () => {
    const broken = [
      { ...ACCOUNT, user_id: undefined },
      { ...ACCOUNT, toolkit: {} },
      { ...ACCOUNT, toolkit: "gmail" },
      { ...ACCOUNT, auth_config: { id: 7 } },
      { ...ACCOUNT, status: "" },
    ];
    for (const body of broken) {
      const { client: c } = client([json(body)]);
      const error = await c.getConnectedAccount("ca_1").catch((err) => err);
      expect(error).toBeInstanceOf(ComposioError);
      expect((error as ComposioError).code).toBe("malformed_response");
    }
  });

  test("validates every auth config in a page, not only the envelope", async () => {
    const good = { id: "ac_1", toolkit: { slug: "gmail" }, is_composio_managed: true, status: "ENABLED" };
    const { client: ok } = client([json({ items: [good], next_cursor: "50" })]);
    expect(await ok.listAuthConfigs("gmail")).toEqual({
      items: [{ id: "ac_1", toolkitSlug: "gmail", authScheme: null, isComposioManaged: true, status: "ENABLED" }],
      nextCursor: "50",
    });
    const { client: bad } = client([json({ items: [good, { id: "ac_2", toolkit: { slug: "gmail" } }] })]);
    await expect(bad.listAuthConfigs("gmail")).rejects.toThrow("malformed");
  });

  test("a connect link must carry an http(s) redirect and the account id", async () => {
    const { client: ok, calls } = client([
      json({ redirect_url: "https://connect.composio.test/link/x", connected_account_id: "ca_9", expires_at: "t" }),
    ]);
    const link = await ok.createConnectLink({
      authConfigId: "ac_1",
      userId: "studio_user_u",
      callbackUrl: "https://studio.test/api/apps/connections/callback?state=s",
    });
    expect(link.connectedAccountId).toBe("ca_9");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      auth_config_id: "ac_1",
      user_id: "studio_user_u",
      callback_url: "https://studio.test/api/apps/connections/callback?state=s",
    });
    const { client: bad } = client([
      json({ redirect_url: "javascript:alert(1)", connected_account_id: "ca_9", expires_at: "t" }),
    ]);
    await expect(
      bad.createConnectLink({ authConfigId: "a", userId: "u", callbackUrl: "https://x.test/" }),
    ).rejects.toThrow("malformed");
  });

  test("creates managed and key-based auth configs with Composio's request shapes", async () => {
    const created = () => json({ toolkit: { slug: "t" }, auth_config: { id: "ac_new", auth_scheme: "X" } }, 201);
    const { client: c, calls } = client([created, created]);
    await c.createAuthConfig("gmail", { type: "use_composio_managed_auth" });
    await c.createAuthConfig("serpapi", { type: "use_custom_auth", authScheme: "API_KEY" });
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({
      toolkit: { slug: "gmail" },
      auth_config: { type: "use_composio_managed_auth" },
    });
    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({
      toolkit: { slug: "serpapi" },
      auth_config: { type: "use_custom_auth", auth_scheme: "API_KEY", credentials: {} },
    });
  });

  test("retries a rate-limited GET once after Retry-After, but never a write", async () => {
    const sleeps: number[] = [];
    const { client: c, calls } = client(
      [json({ error: { slug: "rate_limited" } }, 429, { "Retry-After": "2" }), json(ACCOUNT)],
      sleeps,
    );
    expect((await c.getConnectedAccount("ca_1")).id).toBe("ca_1");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);

    const { client: twice } = client([
      json({}, 429, { "Retry-After": "1" }),
      json({ error: { slug: "rate_limited" } }, 429, { "Retry-After": "1" }),
    ]);
    const error = (await twice.getConnectedAccount("ca_1").catch((err) => err)) as ComposioError;
    expect(error.status).toBe(429);

    const { client: write, calls: writeCalls } = client([json({ error: { slug: "rate_limited" } }, 429)]);
    const writeError = (await write
      .createConnectLink({ authConfigId: "a", userId: "u", callbackUrl: "https://x.test/" })
      .catch((err) => err)) as ComposioError;
    expect(writeError.status).toBe(429);
    expect(writeCalls).toHaveLength(1);
  });

  test("caps a long Retry-After", async () => {
    const sleeps: number[] = [];
    const { client: c } = client([json({}, 429, { "Retry-After": "3600" }), json(ACCOUNT)], sleeps);
    await c.getConnectedAccount("ca_1");
    expect(sleeps).toEqual([10_000]);
  });

  test("errors carry the provider slug, status and untrusted detail without putting detail in Error.message", async () => {
    const { client: c } = client([
      json({ error: { message: "secret token abc", slug: "connected_account_not_found", status: 404 } }, 404),
    ]);
    const error = (await c.getConnectedAccount("ca_x").catch((err) => err)) as ComposioError;
    expect(error.status).toBe(404);
    expect(error.code).toBe("connected_account_not_found");
    expect(error.message).not.toContain("secret token");
    expect(error.detail).toBe("secret token abc");
  });

  test("revoke and delete accept empty success bodies", async () => {
    const { client: c, calls } = client([new Response(null, { status: 204 }), json({ success: true })]);
    await c.revokeConnectedAccount("ca_1");
    await c.deleteConnectedAccount("ca_1");
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "POST /api/v3.1/connected_accounts/ca_1/revoke",
      "DELETE /api/v3.1/connected_accounts/ca_1",
    ]);
  });

  test("a network failure becomes a ComposioError with status 0", async () => {
    const c = createComposioClient({
      apiKey: "k",
      baseUrl: "https://composio.test",
      fetchImpl: (async () => {
        throw new TypeError("connect ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    const error = (await c.getConnectedAccount("ca_1").catch((err) => err)) as ComposioError;
    expect(error).toBeInstanceOf(ComposioError);
    expect(error.status).toBe(0);
  });

  test("lists toolkits in usage order, retired ones on request, parses nested meta, drops unusable entries", async () => {
    const { client: c, calls } = client([
      json({
        items: [
          {
            slug: "Stripe",
            name: "Stripe",
            meta: {
              logo: "https://logos.composio.dev/api/stripe",
              description: "Payments.",
              categories: [{ id: "finance", name: "Finance & Accounting" }, "E-commerce"],
              tools_count: 41.7,
            },
            auth_schemes: ["api_key"],
            composio_managed_auth_schemes: [],
            no_auth: false,
            // Composio's real shape: a reference on every toolkit, retired or not.
            deprecated: { toolkitId: "a90e7d79-4f7a-4ff2-bd7d-19c78640b8f8" },
            auth_config_details: [
              { mode: "API_KEY", fields: { auth_config_creation: { required: [] } } },
              { mode: "OAUTH2", fields: { auth_config_creation: { required: [{ name: "client_id" }] } } },
            ],
          },
          { slug: "has space", name: "Bad" },
          { slug: "noname" },
          {
            slug: "bare",
            name: "Bare",
            meta: { logo: "http://insecure.example/logo.png" },
            deprecated: { toolkitId: "306c35aa-7678-435c-b340-92eb72c9f6e6" },
          },
        ],
        next_cursor: "page2",
      }),
      json({ items: [], next_cursor: null }),
    ]);
    const page = await c.listToolkits("page1", { includeDeprecated: true });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v3.1/toolkits");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "1000",
      sort_by: "usage",
      include_deprecated: "true",
      cursor: "page1",
    });
    expect(page.nextCursor).toBe("page2");
    expect(page.skipped).toBe(2);
    expect(page.items[0]).toEqual({
      slug: "stripe",
      name: "Stripe",
      description: "Payments.",
      logoUrl: "https://logos.composio.dev/api/stripe",
      categories: ["Finance & Accounting", "E-commerce"],
      toolsCount: 41,
      authSchemes: ["API_KEY"],
      managedAuthSchemes: [],
      noAuth: false,
      deprecated: false,
      authConfigFields: { API_KEY: [], OAUTH2: ["client_id"] },
    });
    // Nothing on an item says it is retired; the catalog sync tells from the two listings.
    expect(page.items[1]).toMatchObject({ slug: "bare", logoUrl: null, deprecated: false, categories: [] });
    await c.listToolkits(null, { includeDeprecated: false });
    expect(Object.fromEntries(new URL(calls[1]?.url ?? "").searchParams)).toEqual({ limit: "1000", sort_by: "usage" });
  });

  test("a toolkit list without items is malformed", async () => {
    const { client: c } = client([json({ toolkits: [] })]);
    const error = await c.listToolkits(null, { includeDeprecated: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ComposioError);
    expect((error as ComposioError).code).toBe("malformed_response");
  });

  test("lists a user's connected-account ids and drops any item that belongs to someone else", async () => {
    const { calls, client: c } = client([
      json({
        items: [
          { id: "ca_mine", user_id: "studio_user_a" },
          { id: "ca_theirs", user_id: "studio_user_b" },
        ],
        next_cursor: "p2",
      }),
    ]);
    const page = await c.listConnectedAccountIds("studio_user_a", "p1");
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v3.1/connected_accounts");
    expect(Object.fromEntries(url.searchParams)).toEqual({ user_ids: "studio_user_a", limit: "100", cursor: "p1" });
    expect(page).toEqual({ ids: ["ca_mine"], nextCursor: "p2" });
  });
});
