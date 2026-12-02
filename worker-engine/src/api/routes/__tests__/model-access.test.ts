import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { PgPool } from "@/db/pool.ts";
import type { InstanceProviderKeyRow } from "@/integrations/instance-provider-keys.ts";
import type { ProviderKeyCheck } from "@/integrations/provider-key-validation.ts";
import { DatabaseError, ValidationError } from "@/shared/errors.ts";
import {
  replaceStoredServerProviderKeys,
  type ServerKeyProvider,
  serverProviderKey,
} from "@/shared/server-provider-keys.ts";
import {
  buildModelAccessRouteEntries,
  createModelAccessHandlers,
  MODEL_ACCESS_KEY_PATH,
  MODEL_ACCESS_PATH,
  type ModelAccessDeps,
  modelRunnableFor,
} from "../model-access.ts";

const ADMIN = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const FAKE_KEY = "sk-ant-api03-fake-route-test-key-QRST";
const KEY_ENVS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"] as const;
const pool = {} as PgPool;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(KEY_ENVS.map((name) => [name, process.env[name]]));
  for (const name of KEY_ENVS) delete process.env[name];
  replaceStoredServerProviderKeys({});
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  replaceStoredServerProviderKeys({});
});

function ctx(over: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: ADMIN,
    email: "ada@example.com",
    name: "Ada",
    userRole: "admin",
    sessionToken: "token",
    teamId: TEAM,
    teamName: null,
    teamRole: null,
    ...over,
  };
}

const member = () => ctx({ userRole: "user" });

/** A key store held in memory, recording what it was asked to save. */
function memoryKeyStore() {
  const rows = new Map<ServerKeyProvider, InstanceProviderKeyRow>();
  const saves: { provider: ServerKeyProvider; key: string; updatedBy: string | null }[] = [];
  return {
    rows,
    saves,
    store: {
      read: async () => [...rows.values()],
      upsert: async (_db: unknown, input: { provider: ServerKeyProvider; key: string; updatedBy: string | null }) => {
        saves.push(input);
        const row = {
          provider: input.provider,
          maskedTail: input.key.slice(-4),
          updatedAt: new Date("2026-12-01T10:00:00Z"),
        };
        rows.set(input.provider, row);
        return row;
      },
      remove: async (_db: unknown, provider: ServerKeyProvider) => {
        rows.delete(provider);
      },
    } as unknown as NonNullable<ModelAccessDeps["keyStore"]>,
  };
}

/** Admission that admits only the listed models; everything else is a route refusal. */
function admitOnly(runnable: readonly string[]) {
  const calls: {
    requestedModel?: string;
    requestedProvider: string;
    projectId?: string | null;
    teamId?: string | null;
  }[] = [];
  const admit = (async (
    _pool: unknown,
    input: { requestedModel?: string; requestedProvider: string; projectId?: string | null; teamId?: string | null },
  ) => {
    calls.push(input);
    if (runnable.includes(input.requestedModel ?? "")) return {};
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: "auth_unavailable",
      routeId: `x:${input.requestedModel}`,
      requested: { provider: input.requestedProvider as "claude", model: input.requestedModel ?? "", effort: null },
    });
  }) as unknown as NonNullable<ModelAccessDeps["admit"]>;
  return { admit, calls };
}

function handlers(over: Partial<ModelAccessDeps> = {}) {
  const keys = memoryKeyStore();
  const validations: { provider: ServerKeyProvider; key: string }[] = [];
  const built = createModelAccessHandlers({
    pool,
    admit: admitOnly([]).admit,
    validateKey: async (provider, key): Promise<ProviderKeyCheck> => {
      validations.push({ provider, key });
      return { ok: true };
    },
    flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: false }),
    workerReplicas: () => 1,
    keyStore: keys.store,
    ...over,
  });
  return { ...built, keys, validations };
}

const put = (body: unknown) =>
  new Request(`http://x/model-access/keys/anthropic`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** Run a handler through the shared error handler, as the route table does. */
async function respond(run: () => Promise<Response>): Promise<Response> {
  return (await withErrorHandler(run)(new Request("http://x/"))) as Response;
}

const selectable = CAPABILITY_ROWS.filter((row) => row.selectable);

describe("GET /model-access", () => {
  test("a non-admin gets only status and can_manage", async () => {
    const { get } = handlers({ admit: admitOnly(["claude-sonnet-5-5"]).admit });
    const body = await (await get(new Request("http://x/model-access"), member())).json();
    expect(body).toEqual({ status: "ready", can_manage: false });
  });

  test("a non-admin with nothing runnable reads none", async () => {
    const { get } = handlers();
    expect(await (await get(new Request("http://x/model-access"), member())).json()).toEqual({
      status: "none",
      can_manage: false,
    });
  });

  test("an impersonated admin is not a manager", async () => {
    const { get } = handlers();
    const body = await (await get(new Request("http://x/model-access"), ctx({ impersonatedByUserId: "s" }))).json();
    expect(body).toEqual({ status: "none", can_manage: false });
  });

  test("an admin gets every selectable model judged by admission, the keys and subscriptions", async () => {
    const { admit, calls } = admitOnly(["claude-sonnet-5-5"]);
    const { get, keys } = handlers({ admit });
    process.env.OPENAI_API_KEY = "sk-env-openai-key-ENV1";
    replaceStoredServerProviderKeys({ anthropic: FAKE_KEY });
    keys.rows.set("anthropic", {
      provider: "anthropic",
      maskedTail: "QRST",
      updatedAt: new Date("2026-12-01T10:00:00Z"),
    });

    const response = await get(new Request("http://x/model-access"), ctx());
    const text = await response.text();
    const body = JSON.parse(text);

    expect(body.status).toBe("ready");
    expect(body.can_manage).toBe(true);
    expect(body.models).toEqual(
      selectable.map((row) => ({ id: row.id, provider: row.provider, runnable: row.id === "claude-sonnet-5-5" })),
    );
    expect(calls.map((call) => call.requestedModel)).toEqual(selectable.map((row) => row.id));
    expect(body.keys).toEqual([
      {
        provider: "anthropic",
        configured: true,
        source: "stored",
        masked_tail: "QRST",
        updated_at: "2026-12-01T10:00:00.000Z",
      },
      { provider: "openai", configured: true, source: "env", masked_tail: "ENV1", updated_at: null },
      { provider: "openrouter", configured: false, source: null, masked_tail: null, updated_at: null },
    ]);
    expect(body.subscriptions).toEqual({ claude: true, codex: false });
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("sk-env-openai-key-ENV1");
  });

  test("subscriptions are off when personal accounts are off", async () => {
    const { get } = handlers({ flags: () => ({ accountsEnabled: false, claudeEnabled: true, codexEnabled: true }) });
    const body = await (await get(new Request("http://x/model-access"), ctx())).json();
    expect(body.subscriptions).toEqual({ claude: false, codex: false });
  });
});

describe("GET /model-access?project_id=", () => {
  const PROJECT = "11111111-2222-4333-8444-555555555555";
  const roles = (role: "owner" | "viewer" | "none") =>
    (async () => new Map([[PROJECT, role]])) as unknown as NonNullable<ModelAccessDeps["projectAccessRoles"]>;

  test("judges every model in the project the person is sending into, under the project's team", async () => {
    const { admit, calls } = admitOnly(["claude-sonnet-5-5"]);
    const { get } = handlers({
      admit,
      projectAccessRoles: roles("viewer"),
      projectTeamId: async () => "team-of-the-project",
    });
    const response = await get(new Request(`http://x/model-access?project_id=${PROJECT}`), ctx());
    expect(response.status).toBe(200);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.projectId === PROJECT)).toBe(true);
    // The caller's home team is not the project's: its model policy must not decide here.
    expect(calls.every((call) => call.teamId === "team-of-the-project")).toBe(true);
  });

  test("a project the caller cannot see is a 404, a malformed id a 400, and no admission runs", async () => {
    const { admit, calls } = admitOnly([]);
    const { get } = handlers({ admit, projectAccessRoles: roles("none") });
    const hidden = await respond(() => get(new Request(`http://x/model-access?project_id=${PROJECT}`), member()));
    expect(hidden.status).toBe(404);
    const malformed = await respond(() => get(new Request("http://x/model-access?project_id=nope"), ctx()));
    expect(malformed.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("without the parameter, readiness is judged with no project, as before", async () => {
    const { admit, calls } = admitOnly([]);
    const { get } = handlers({ admit });
    await get(new Request("http://x/model-access"), ctx());
    expect(calls.every((call) => call.projectId === null)).toBe(true);
  });
});

describe("modelRunnableFor", () => {
  test("asks turn admission about a new, unlocked turn for the caller and their team", async () => {
    const seen: unknown[] = [];
    const admit = (async (_pool: unknown, input: unknown) => {
      seen.push(input);
      return {};
    }) as unknown as NonNullable<ModelAccessDeps["admit"]>;
    expect(await modelRunnableFor(pool, ctx(), { id: "gpt-6-luna", provider: "codex" }, admit)).toBe(true);
    expect(seen).toEqual([
      {
        actorUserId: ADMIN,
        teamId: TEAM,
        projectId: null,
        requestedProvider: "codex",
        requestedModel: "gpt-6-luna",
        bindingLocked: false,
        prompt: null,
      },
    ]);
  });

  test("an admission refusal (route or 4xx) is not runnable; any other failure propagates", async () => {
    const refuse = (error: Error) =>
      (async () => {
        throw error;
      }) as unknown as NonNullable<ModelAccessDeps["admit"]>;
    const model = { id: "claude-sonnet-5-5", provider: "claude" as const };
    expect(
      await modelRunnableFor(pool, ctx(), model, refuse(new ValidationError("model is not allowed for your team"))),
    ).toBe(false);
    await expect(modelRunnableFor(pool, ctx(), model, refuse(new DatabaseError("down")))).rejects.toThrow("down");
  });
});

describe("PUT /model-access/keys/:provider", () => {
  test("a non-admin and an impersonated admin are refused before anything is checked", async () => {
    for (const caller of [member(), ctx({ impersonatedByUserId: "support" })]) {
      const { put: putKey, validations, keys } = handlers();
      const response = await respond(() => putKey(put({ key: FAKE_KEY }), caller, "anthropic"));
      expect(response.status).toBe(403);
      expect(validations).toHaveLength(0);
      expect(keys.saves).toHaveLength(0);
    }
  });

  test("checks, stores, updates the in-memory key and answers the row without the key", async () => {
    const logs: string[] = [];
    const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    const err = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    try {
      const { put: putKey, validations, keys } = handlers();
      const response = await respond(() => putKey(put({ key: `  ${FAKE_KEY}\n` }), ctx(), "anthropic"));
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(JSON.parse(text)).toEqual({
        provider: "anthropic",
        configured: true,
        source: "stored",
        masked_tail: "QRST",
        updated_at: "2026-12-01T10:00:00.000Z",
      });
      expect(text).not.toContain(FAKE_KEY);
      expect(validations).toEqual([{ provider: "anthropic", key: FAKE_KEY }]);
      expect(keys.saves).toEqual([{ provider: "anthropic", key: FAKE_KEY, updatedBy: ADMIN }]);
      expect(serverProviderKey("anthropic")).toBe(FAKE_KEY);
      expect(logs.join("")).not.toContain(FAKE_KEY);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  test.each([
    ["format", 400, "MODEL_KEY_FORMAT"],
    ["invalid", 400, "MODEL_KEY_INVALID"],
    ["unavailable", 502, "MODEL_KEY_CHECK_UNAVAILABLE"],
  ] as const)("a %s verdict answers %p %s, stores nothing and never echoes the key", async (reason, status, code) => {
    const { put: putKey, keys } = handlers({ validateKey: async () => ({ ok: false, reason }) });
    const response = await respond(() => putKey(put({ key: FAKE_KEY }), ctx(), "anthropic"));
    const text = await response.text();
    expect(response.status).toBe(status);
    expect(JSON.parse(text).code).toBe(code);
    expect(text).not.toContain(FAKE_KEY);
    expect(keys.saves).toHaveLength(0);
    expect(serverProviderKey("anthropic")).toBeUndefined();
  });

  test("a missing or non-string key is checked as an empty one (a format refusal)", async () => {
    const seen: { provider: ServerKeyProvider; key: string }[] = [];
    const { put: putKey } = handlers({
      validateKey: async (provider, key) => {
        seen.push({ provider, key });
        return { ok: false, reason: "format" };
      },
    });
    const response = await respond(() => putKey(put({ key: 42 }), ctx(), "openai"));
    expect(response.status).toBe(400);
    expect(seen).toEqual([{ provider: "openai", key: "" }]);
  });

  test("an unknown provider is a 400", async () => {
    const { put: putKey } = handlers();
    expect((await respond(() => putKey(put({ key: FAKE_KEY }), ctx(), "mistral"))).status).toBe(400);
  });
});

describe("DELETE /model-access/keys/:provider", () => {
  test("a non-admin is refused", async () => {
    const { remove } = handlers();
    const response = await respond(() => remove(new Request("http://x/", { method: "DELETE" }), member(), "openai"));
    expect(response.status).toBe(403);
  });

  test("removes the stored key and answers the row as it now stands", async () => {
    const { remove, keys } = handlers();
    replaceStoredServerProviderKeys({ openrouter: "sk-or-v1-fake-stored" });
    keys.rows.set("openrouter", { provider: "openrouter", maskedTail: "ored", updatedAt: new Date() });
    const response = await respond(() => remove(new Request("http://x/", { method: "DELETE" }), ctx(), "openrouter"));
    expect(await response.json()).toEqual({
      provider: "openrouter",
      configured: false,
      source: null,
      masked_tail: null,
      updated_at: null,
    });
    expect(keys.rows.has("openrouter")).toBe(false);
    expect(serverProviderKey("openrouter")).toBeUndefined();
  });

  test("an env key still configures the provider after the stored one is removed", async () => {
    process.env.OPENAI_API_KEY = "sk-env-openai-key-ENV2";
    const { remove } = handlers();
    const response = await respond(() => remove(new Request("http://x/", { method: "DELETE" }), ctx(), "openai"));
    expect(await response.json()).toEqual({
      provider: "openai",
      configured: true,
      source: "env",
      masked_tail: "ENV2",
      updated_at: null,
    });
  });
});

describe("several workers", () => {
  test("saving or removing a stored key is refused, so no worker keeps a key another dropped", async () => {
    const { put: putKey, remove, keys, validations } = handlers({ workerReplicas: () => 3 });
    const saved = await respond(() => putKey(put({ key: FAKE_KEY }), ctx(), "anthropic"));
    expect(saved.status).toBe(409);
    expect((await saved.json()).code).toBe("MODEL_KEYS_NEED_ENV");
    expect(validations).toEqual([]);
    const removed = await respond(() => remove(new Request("http://x/", { method: "DELETE" }), ctx(), "openai"));
    expect(removed.status).toBe(409);
    expect(keys.rows.size).toBe(0);
  });
});

describe("route table", () => {
  test("mounts the three routes, all signed-in", () => {
    const entries = buildModelAccessRouteEntries(pool);
    expect(entries.map((entry) => [entry.method, entry.path, entry.access])).toEqual([
      ["GET", MODEL_ACCESS_PATH, "auth"],
      ["PUT", MODEL_ACCESS_KEY_PATH, "auth"],
      ["DELETE", MODEL_ACCESS_KEY_PATH, "auth"],
    ]);
    expect(MODEL_ACCESS_PATH).toBe("/model-access");
    expect(MODEL_ACCESS_KEY_PATH).toBe("/model-access/keys/:provider(segment)");
  });
});
