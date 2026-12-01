import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  type ConnectedItem,
  type ConnectedMutationApi,
  changeConnectedItemScope,
  listConnected,
  removeConnectedItem,
} from "../connected";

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

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  storage.clear();
});

const connectedItem = (overrides: Partial<ConnectedItem> = {}): ConnectedItem => ({
  kind: "app",
  id: "connection-id",
  ref: "notion",
  name: "Notion",
  logoUrl: null,
  scopeType: "user",
  scopeId: "user-id",
  owner: { id: "user-id", displayName: "Owner" },
  mine: true,
  status: "active",
  manage: { kind: "app_connection", id: "connection-id" },
  ...overrides,
});

function mutationApi() {
  return {
    disconnectApp: mock(async () => undefined),
    removeAppScope: mock(async () => undefined),
    setAppScope: mock(async () => undefined),
    bindSkill: mock(async () => ({ skill: {} })),
    unbindSkill: mock(async () => ({ skill: {} })),
    bindMcpInstallation: mock(async () => ({ binding: {}, server: {} })),
    unbindMcpInstallation: mock(async () => ({ server: {} })),
  } as unknown as ConnectedMutationApi;
}

describe("connected API", () => {
  test("parses management targets and read-only rows", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        Response.json({
          items: [
            {
              kind: "app",
              id: "connection-id",
              ref: "notion",
              name: "Notion",
              logo_url: null,
              scope_type: "user",
              scope_id: "user-id",
              owner: { id: "user-id", display_name: "Owner" },
              mine: true,
              status: "active",
              manage: { kind: "app_connection", id: "connection-id" },
            },
            {
              kind: "skill",
              id: "binding-id",
              ref: "brand-guidelines",
              name: "Brand guidelines",
              logo_url: null,
              scope_type: "team",
              scope_id: "team-id",
              owner: null,
              mine: false,
              status: "connected",
              manage: null,
            },
          ],
        }),
      ),
    ) as unknown as typeof fetch;

    const result = await listConnected();

    expect(result.items[0]?.manage).toEqual({ kind: "app_connection", id: "connection-id" });
    expect(result.items[1]?.manage).toBeNull();
  });

  test("sends non-user scopes and ids in the connected query", async () => {
    const urls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      urls.push(url);
      return Promise.resolve(Response.json({ items: [] }));
    }) as unknown as typeof fetch;

    await listConnected("project", "project/id");

    expect(urls[0]).toContain("/connected?scope=project&scope_id=project%2Fid");
  });

  test("removes each management kind through its owning API", async () => {
    const cases: Array<[ConnectedItem, keyof ConnectedMutationApi, unknown[]]> = [
      [connectedItem(), "disconnectApp", ["connection-id"]],
      [
        connectedItem({ scopeType: "project", scopeId: "project-id", manage: { kind: "app_scope", id: "scope-id" } }),
        "removeAppScope",
        ["scope-id"],
      ],
      [
        connectedItem({ kind: "skill", ref: "research", manage: { kind: "skill_binding", id: "research" } }),
        "unbindSkill",
        ["research", "user", "user-id"],
      ],
      [
        connectedItem({
          kind: "mcp",
          scopeType: "team",
          scopeId: "team-id",
          manage: { kind: "mcp_binding", id: "install-id" },
        }),
        "unbindMcpInstallation",
        ["install-id", { scopeType: "team", scopeId: null }],
      ],
    ];

    for (const [item, method, expected] of cases) {
      const api = mutationApi();
      await removeConnectedItem(item, api);
      expect(api[method]).toHaveBeenCalledWith(...expected);
    }
  });

  test("changes app, skill, and MCP scopes with the correct identifiers", async () => {
    const appApi = mutationApi();
    await changeConnectedItemScope(connectedItem(), { type: "project", id: "project-id", name: "Launch" }, appApi);
    expect(appApi.setAppScope).toHaveBeenCalledWith({
      toolkit: "notion",
      scopeType: "project",
      scopeId: "project-id",
    });

    const skillApi = mutationApi();
    await changeConnectedItemScope(
      connectedItem({ kind: "skill", ref: "research", manage: { kind: "skill_binding", id: "research" } }),
      { type: "team", id: "team-id" },
      skillApi,
    );
    expect(skillApi.unbindSkill).toHaveBeenCalledWith("research", "user", "user-id");
    expect(skillApi.bindSkill).toHaveBeenCalledWith("research", "team", null);

    const mcpApi = mutationApi();
    await changeConnectedItemScope(
      connectedItem({
        kind: "mcp",
        scopeType: "project",
        scopeId: "project-id",
        manage: { kind: "mcp_binding", id: "install-id" },
      }),
      { type: "user", id: "user-id" },
      mcpApi,
    );
    expect(mcpApi.unbindMcpInstallation).toHaveBeenCalledWith("install-id", {
      scopeType: "project",
      scopeId: "project-id",
    });
    expect(mcpApi.bindMcpInstallation).toHaveBeenCalledWith("install-id", {
      scopeType: "user",
      scopeId: "user-id",
    });
  });

  test("writes an app scope and accepts the server's wrapped response", async () => {
    const captures: Array<{ url: string; method: string; body: string | null }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
      });
      return Promise.resolve(
        Response.json({
          scope: {
            id: "scope-id",
            toolkit: "notion",
            scope_type: "project",
            scope_id: "project-id",
          },
        }),
      );
    }) as unknown as typeof fetch;

    await changeConnectedItemScope(connectedItem(), { type: "project", id: "project-id", name: "Launch" });

    expect(captures[0]?.url).toContain("/apps/scopes");
    expect(captures[0]?.method).toBe("PUT");
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({
      toolkit: "notion",
      scope_type: "project",
      scope_id: "project-id",
    });
  });
});
