import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { configureSealedPolicyRevocation } from "@/queue/turn-sealed-policy.ts";
import { decryptKeychainValue } from "@/secrets/keychain.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";
import {
  buildKeychainRouteEntries,
  createKeychainHandlers,
  KEYCHAIN_ERROR_MESSAGES,
  KEYCHAIN_SEALED_LIMIT,
  SHARED_KEYCHAIN_NAME_MESSAGE,
} from "../keychain.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_TEAM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const FAKE_VALUE = "fake-keychain-test-value-4f2a";

const adminCtx: AuthContext = {
  userId: USER_ID,
  email: "admin@test.local",
  name: "Admin",
  userRole: "user",
  sessionToken: "session",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "admin",
};
const memberCtx: AuthContext = { ...adminCtx, teamRole: "member" };
const otherMemberCtx: AuthContext = { ...memberCtx, userId: OTHER_USER_ID, email: "other@test.local" };

interface FakeEntry {
  id: string;
  team_id: string;
  scope_type: string;
  scope_id: string;
  name: string;
  ciphertext: string;
  masked_tail: string | null;
  description: string | null;
  sealed: boolean;
  sealed_host: string | null;
  sealed_header: string | null;
  updated_by: string | null;
}

/** Answers exactly the queries the keychain routes and the project checks send. */
class FakePool {
  entries: FakeEntry[] = [];
  project = { id: PROJECT_ID, visibility: "private", default_access: "view", created_by: "someone-else" };
  collaborators: Record<string, "editor" | "viewer"> = {};
  sealedSharing = 0;
  statements: string[] = [];

  connect = async () => ({ query: this.query, release: () => undefined });

  query = async <T = unknown>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> => {
    this.statements.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
    const rows = (value: unknown[]) => ({ rows: value as T[], rowCount: value.length });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes("pg_advisory_xact_lock")) return rows([]);
    if (sql.includes("FROM projects")) return rows(params[0] === this.project.id ? [this.project] : []);
    if (sql.includes("FROM project_collaborators")) {
      const role = this.collaborators[params[1] as string];
      return rows(role ? [{ role }] : []);
    }
    if (sql.includes("AS count")) return rows([{ count: this.sealedSharing }]);
    if (sql.includes("SELECT sealed FROM keychain_entries")) {
      const [scopeType, scopeId, name] = params;
      return rows(this.entries.filter((e) => e.scope_type === scopeType && e.scope_id === scopeId && e.name === name));
    }
    if (sql.includes("SELECT id::text, team_id::text FROM keychain_entries")) {
      const [scopeType, scopeId, name] = params;
      return rows(this.entries.filter((e) => e.scope_type === scopeType && e.scope_id === scopeId && e.name === name));
    }
    if (sql.includes("INSERT INTO keychain_entries")) {
      const [id, team_id, scope_type, scope_id, name, ciphertext, masked_tail, description, sealed, host, header, by] =
        params as [
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          boolean,
          string | null,
          string | null,
          string,
        ];
      this.entries = this.entries.filter((e) => e.id !== id);
      this.entries.push({
        id,
        team_id,
        scope_type,
        scope_id,
        name,
        ciphertext,
        masked_tail,
        description,
        sealed,
        sealed_host: host,
        sealed_header: header,
        updated_by: by,
      });
      return rows([{ id }]);
    }
    // The member's team group rule: in no group, so team keys are theirs to read.
    if (sql.includes("AS viewer_scope")) return rows([{ role: "member", viewer_scope: "team" }]);
    if (sql.includes("DELETE FROM keychain_entries")) {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.id !== params[0]);
      return { rows: [], rowCount: before - this.entries.length };
    }
    if (sql.includes("FROM keychain_entries k")) {
      const metadata = (e: FakeEntry) => {
        const { ciphertext: _ciphertext, ...rest } = e;
        return { ...rest, updated_by_name: "Admin", created_at: "t0", updated_at: "t0" };
      };
      if (sql.includes("k.id = $1")) return rows(this.entries.filter((e) => e.id === params[0]).map(metadata));
      return rows(this.entries.filter((e) => e.scope_type === params[0] && e.scope_id === params[1]).map(metadata));
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
}

let pool: FakePool;
let handlers: ReturnType<typeof createKeychainHandlers>;
let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  pool = new FakePool();
  handlers = createKeychainHandlers({ pool: pool as unknown as PgPool, runtimeHosts: ["studio.example.dev"] });
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

function put(ctx: AuthContext, scope: string, scopeId: string, name: string, body: Record<string, unknown>) {
  const req = new Request(`http://studio.test/keychain/${scope}/${scopeId}/${name}`, {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  return handlers.put(req, ctx);
}

function list(ctx: AuthContext, scope: string, scopeId: string) {
  return handlers.list(new Request(`http://studio.test/keychain?scope_type=${scope}&scope_id=${scopeId}`), ctx);
}

function remove(ctx: AuthContext, id: string) {
  return handlers.remove(new Request(`http://studio.test/keychain/${id}`, { method: "DELETE" }), ctx);
}

async function code(response: Promise<Response>): Promise<{ status: number; code: string; suggested?: string }> {
  const res = await response;
  const body = (await res.json()) as { code: string; suggested_name?: string };
  return { status: res.status, code: body.code, suggested: body.suggested_name };
}

describe("keychain routes — who may do what", () => {
  test("a person reads and writes only their own keys", async () => {
    const res = await put(memberCtx, "user", USER_ID, "MY_TOKEN", { value: FAKE_VALUE });
    expect(res.status).toBe(200);
    expect((await (await list(memberCtx, "user", USER_ID)).json()).entries).toHaveLength(1);
    await expect(list(otherMemberCtx, "user", USER_ID)).rejects.toThrow(NotFoundError);
    await expect(put(otherMemberCtx, "user", USER_ID, "MY_TOKEN", { value: FAKE_VALUE })).rejects.toThrow(
      NotFoundError,
    );
  });

  test("a project viewer lists but cannot write; a non-collaborator on a private project sees nothing", async () => {
    pool.collaborators[USER_ID] = "viewer";
    expect((await list(memberCtx, "project", PROJECT_ID)).status).toBe(200);
    await expect(put(memberCtx, "project", PROJECT_ID, "DEMO_KEY", { value: FAKE_VALUE })).rejects.toThrow(
      NotFoundError,
    );
    await expect(list(otherMemberCtx, "project", PROJECT_ID)).rejects.toThrow(NotFoundError);
    pool.collaborators[USER_ID] = "editor";
    expect((await put(memberCtx, "project", PROJECT_ID, "DEMO_KEY", { value: FAKE_VALUE })).status).toBe(200);
  });

  test("team members read the team's names; only admins write; another team's id reads as missing", async () => {
    expect((await list(memberCtx, "team", TEAM_ID)).status).toBe(200);
    await expect(put(memberCtx, "team", TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE })).rejects.toThrow(NotFoundError);
    expect((await put(adminCtx, "team", TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE })).status).toBe(200);
    await expect(put(adminCtx, "team", OTHER_TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE })).rejects.toThrow(
      NotFoundError,
    );
    await expect(list(adminCtx, "team", OTHER_TEAM_ID)).rejects.toThrow(NotFoundError);
  });

  test("delete is authorized from the stored entry", async () => {
    await put(adminCtx, "team", TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE });
    const id = pool.entries[0]?.id ?? "";
    await expect(remove(memberCtx, id)).rejects.toThrow(NotFoundError);
    expect((await remove(adminCtx, id)).status).toBe(204);
    expect(pool.entries).toHaveLength(0);
    await expect(remove(adminCtx, id)).rejects.toThrow(NotFoundError);
    await expect(remove(adminCtx, "not-a-uuid")).rejects.toThrow(NotFoundError);
  });
});

describe("keychain routes — values stay write-only", () => {
  test("no response carries the value; the row stores ciphertext bound to it and a four-character tail", async () => {
    const saved = await put(adminCtx, "team", TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE, description: " CI key " });
    const savedText = await saved.text();
    const listed = await (await list(adminCtx, "team", TEAM_ID)).text();
    for (const text of [savedText, listed]) {
      expect(text).not.toContain(FAKE_VALUE);
      expect(text).not.toContain("ciphertext");
    }
    expect(JSON.parse(savedText).entry).toMatchObject({
      name: "SHARED_KEY",
      masked_tail: "4f2a",
      description: "CI key",
    });

    const row = pool.entries[0] as FakeEntry;
    expect(row.ciphertext).not.toContain(FAKE_VALUE);
    const identity = { id: row.id, scopeType: "team", scopeId: TEAM_ID, name: "SHARED_KEY" };
    expect(decryptKeychainValue(identity, row.ciphertext)).toBe(FAKE_VALUE);
  });

  test("replacing a value keeps the entry id", async () => {
    await put(adminCtx, "team", TEAM_ID, "SHARED_KEY", { value: FAKE_VALUE });
    const firstId = pool.entries[0]?.id;
    await put(adminCtx, "team", TEAM_ID, "SHARED_KEY", { value: `${FAKE_VALUE}-rotated` });
    expect(pool.entries.map((e) => e.id)).toEqual([firstId as string]);
  });
});

describe("keychain routes — 400 codes", () => {
  test.each([
    ["lower_case", "invalid_name"],
    ["LD_PRELOAD", "reserved_name"],
    ["HTTPS_PROXY", "reserved_name"],
  ])("name %s → %s", async (name, expected) => {
    expect(await code(put(adminCtx, "team", TEAM_ID, name, { value: FAKE_VALUE }))).toEqual({
      status: 400,
      code: expected,
      suggested: undefined,
    });
  });

  test("a shared key needs a credential suffix; a personal key does not", async () => {
    const shared = await put(adminCtx, "project", PROJECT_ID, "FOO", { value: FAKE_VALUE });
    expect(shared.status).toBe(400);
    expect(await shared.json()).toMatchObject({ code: "invalid_name", message: SHARED_KEYCHAIN_NAME_MESSAGE });
    expect((await code(put(adminCtx, "team", TEAM_ID, "MAX_THINKING_TOKENS", { value: FAKE_VALUE }))).code).toBe(
      "invalid_name",
    );
    expect((await put(memberCtx, "user", USER_ID, "FOO", { value: FAKE_VALUE })).status).toBe(200);
    expect((await put(adminCtx, "project", PROJECT_ID, "SENTRY_DSN", { value: FAKE_VALUE })).status).toBe(200);
    const malformed = await put(adminCtx, "project", PROJECT_ID, "lower_case", { value: FAKE_VALUE });
    expect(((await malformed.json()) as { message: string }).message).toBe(KEYCHAIN_ERROR_MESSAGES.invalid_name);
    for (const [scope, id, ctx] of [
      ["project", PROJECT_ID, adminCtx],
      ["user", USER_ID, memberCtx],
      ["team", TEAM_ID, adminCtx],
    ] as const) {
      expect((await code(put(ctx, scope, id, "XDG_CONFIG_HOME", { value: FAKE_VALUE }))).code).toBe("reserved_name");
    }
  });

  test("an engine name is refused with a rename to suggest", async () => {
    expect(await code(put(adminCtx, "team", TEAM_ID, "OPENAI_API_KEY", { value: FAKE_VALUE }))).toEqual({
      status: 400,
      code: "engine_reserved_name",
      suggested: "MY_OPENAI_API_KEY",
    });
    expect(await code(put(adminCtx, "project", PROJECT_ID, "CLAUDE_CODE_SHELL_PREFIX", { value: FAKE_VALUE }))).toEqual(
      {
        status: 400,
        code: "engine_reserved_name",
        suggested: "MY_CLAUDE_CODE_SHELL_PREFIX",
      },
    );
  });

  test("value bounds", async () => {
    expect((await code(put(adminCtx, "team", TEAM_ID, "K_KEY", { value: "12345678" }))).code).toBe("value_too_short");
    expect((await code(put(adminCtx, "team", TEAM_ID, "K_KEY", { value: "x".repeat(8193) }))).code).toBe(
      "value_too_long",
    );
    await expect(put(adminCtx, "team", TEAM_ID, "K_KEY", { value: 42 })).rejects.toThrow(ValidationError);
    expect((await put(adminCtx, "team", TEAM_ID, "STAGING_ADMIN_USERNAME", { value: "admin" })).status).toBe(200);
    expect((await code(put(adminCtx, "team", TEAM_ID, "STAGING_ADMIN_PASSWORD", { value: "short" }))).code).toBe(
      "value_too_short",
    );
  });

  test("sealed keys need a shared scope, a public API host and a key header", async () => {
    const sealed = { value: FAKE_VALUE, sealed: true, sealed_host: "api.stripe.com" };
    expect((await code(put(adminCtx, "user", USER_ID, "MINE_KEY", sealed))).code).toBe("sealed_requires_shared_scope");
    for (const sealed_host of ["https://api.stripe.com", "localhost", "studio.example.dev", "10.0.0.1"]) {
      expect((await code(put(adminCtx, "team", TEAM_ID, "S_KEY", { ...sealed, sealed_host }))).code).toBe(
        "invalid_sealed_host",
      );
    }
    expect((await code(put(adminCtx, "team", TEAM_ID, "S_KEY", { ...sealed, sealed_header: "Cookie" }))).code).toBe(
      "invalid_sealed_header",
    );
    await expect(
      put(adminCtx, "team", TEAM_ID, "S_KEY", { value: FAKE_VALUE, sealed_host: "api.stripe.com" }),
    ).rejects.toThrow(ValidationError);
    expect(pool.entries).toHaveLength(0);
  });

  test("a sealed key defaults to the Authorization header and stores only the header name", async () => {
    const res = await put(adminCtx, "project", PROJECT_ID, "STRIPE_KEY", {
      value: FAKE_VALUE,
      sealed: true,
      sealed_host: "API.Stripe.com",
    });
    expect(res.status).toBe(200);
    expect((await res.json()).entry).toMatchObject({
      sealed: true,
      sealed_host: "api.stripe.com",
      sealed_header: "authorization",
    });
  });

  test(`the ${KEYCHAIN_SEALED_LIMIT + 1}st sealed key sharing one project policy is refused`, async () => {
    pool.sealedSharing = KEYCHAIN_SEALED_LIMIT;
    const body = { value: FAKE_VALUE, sealed: true, sealed_host: "api.stripe.com" };
    expect((await code(put(adminCtx, "team", TEAM_ID, "S_KEY", body))).code).toBe("sealed_limit_reached");
    expect(pool.entries).toHaveLength(0);
    pool.sealedSharing = KEYCHAIN_SEALED_LIMIT - 1;
    expect((await put(adminCtx, "team", TEAM_ID, "S_KEY", body)).status).toBe(200);
  });
});

describe("keychain routes — sealed revocation", () => {
  /** Records each project VM the routes open to push a recomputed sealed policy. */
  function recordRevocations(): string[] {
    const opened: string[] = [];
    const leases = {
      async openNonTurn(input: { projectId: string; reason: string; ifAwake?: boolean }) {
        opened.push(`${input.projectId}:${input.reason}:${input.ifAwake}`);
        const handle = { name: "unused", applySealedPolicy: async () => undefined };
        return { handle, woke: false, lost: new AbortController().signal, release: async () => undefined };
      },
    };
    configureSealedPolicyRevocation({ pool: pool as unknown as PgPool, leases: leases as never });
    return opened;
  }
  afterEach(() => configureSealedPolicyRevocation(null));

  const sealedBody = { value: FAKE_VALUE, sealed: true, sealed_host: "api.stripe.com" };

  test("deleting a sealed project key pushes the project VM's policy before answering", async () => {
    await put(adminCtx, "project", PROJECT_ID, "STRIPE_KEY", sealedBody);
    const opened = recordRevocations();
    expect((await remove(adminCtx, pool.entries[0]?.id ?? "")).status).toBe(204);
    expect(opened).toEqual([`${PROJECT_ID}:keychain_policy:true`]);
  });

  test("replacing or unsealing a sealed key revokes; a new or readable key does not", async () => {
    const opened = recordRevocations();
    await put(adminCtx, "project", PROJECT_ID, "STRIPE_KEY", sealedBody);
    await put(adminCtx, "project", PROJECT_ID, "PLAIN_KEY", { value: FAKE_VALUE });
    await remove(adminCtx, pool.entries.find((e) => e.name === "PLAIN_KEY")?.id ?? "");
    expect(opened).toEqual([]);
    await put(adminCtx, "project", PROJECT_ID, "STRIPE_KEY", { ...sealedBody, value: `${FAKE_VALUE}-rotated` });
    await put(adminCtx, "project", PROJECT_ID, "STRIPE_KEY", { value: FAKE_VALUE });
    expect(opened).toEqual([`${PROJECT_ID}:keychain_policy:true`, `${PROJECT_ID}:keychain_policy:true`]);
  });
});

test("the route family mounts list, put and delete", () => {
  const entries = buildKeychainRouteEntries(new FakePool() as unknown as PgPool);
  expect(entries.map((entry) => [entry.id, entry.method, entry.path, entry.access])).toEqual([
    ["keychain.list", "GET", "/keychain", "auth"],
    ["keychain.put", "PUT", "/keychain/:scopeType(segment)/:scopeId(uuid)/:name(segment)", "auth"],
    ["keychain.delete", "DELETE", "/keychain/:id(uuid)", "auth"],
  ]);
});
