/**
 * First run through the real HTTP server and a real database: a stranger cannot
 * take a fresh Studio, the owner gets in with the one-time code and no mail
 * sender, and a Studio that already has users (Production) is unchanged.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Redis from "ioredis";
import type { ServerInstance } from "@/api/server.ts";
import { type InstallState, prepareInstallState, SETUP_CODE_RELATIVE_PATH } from "@/auth/setup-code.ts";
import { createFetchAdapter, type FetchAdapter } from "../../__tests__/in-process-fetch.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
const DB_AVAILABLE = await isDbReachable();
const MAIL_ENV = ["MAILTRAP_API_KEY", "SKIP_EMAIL_VERIFICATION"] as const;
const savedMailEnv = Object.fromEntries(MAIL_ENV.map((key) => [key, process.env[key]]));

let pool: PgPool;
let redis: Redis;
let root: string;
const servers: ServerInstance[] = [];

async function bootServer(installState?: InstallState): Promise<FetchAdapter> {
  const { createServer } = await import("../server.ts");
  const stub = { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never;
  const srv = createServer({
    pool,
    redis,
    eventBus: stub,
    eventStore: { append: async () => {}, getEvents: async () => [] } as never,
    port: 0,
    installState,
  });
  servers.push(srv);
  return createFetchAdapter(srv);
}

async function freshInstall(): Promise<{ api: FetchAdapter; code: string; state: InstallState }> {
  let line = "";
  const state = await prepareInstallState({
    pool,
    publicAppUrl: "http://localhost:5173",
    codePath: join(root, SETUP_CODE_RELATIVE_PATH),
    print: (printed) => (line = printed),
  });
  return { api: await bootServer(state), code: line.split("#code=")[1]!, state };
}

const post = (api: FetchAdapter, path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const owner = (setupCode: unknown) => ({
  setup_code: setupCode,
  name: "Owner",
  email: "owner@example.test",
  password: "OwnerPass1!",
});

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  pool = await getTestPool();
  const IORedis = (await import("ioredis")).default;
  redis = new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
  await redis.connect();
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "auth-install-"));
  // No mail sender at all: the owner must still get in.
  for (const key of MAIL_ENV) delete process.env[key];
});

beforeEach(async () => {
  if (DB_AVAILABLE) await cleanupAuth(pool);
});

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  for (const srv of servers) srv.server.stop(true);
  await cleanupAuth(pool);
  redis.disconnect();
  await teardownPool();
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedMailEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe.skipIf(!DB_AVAILABLE)("first run install", () => {
  test("a fresh Studio reports install_required and refuses every sign-up until the owner exists", async () => {
    const { api } = await freshInstall();

    const admission = await api("/auth/admission");
    expect(await admission.json()).toEqual({ admission_mode: "public", install_required: true, direct_providers: [] });

    const register = await post(api, "/auth/register", {
      name: "Stranger",
      email: "s@example.test",
      password: "Stranger1!",
    });
    expect(register.status).toBe(409);
    expect(await register.json()).toMatchObject({
      code: "INSTALL_REQUIRED",
      message: "This Studio is being set up — ask the owner for the setup link",
    });
  });

  test.each([
    ["missing", undefined],
    ["wrong", "AAAA-BBBB-CCCC"],
    ["not a string", 123],
  ])("a %s setup code is refused and creates nothing", async (_label, setupCode) => {
    const { api } = await freshInstall();
    const res = await post(api, "/auth/install", owner(setupCode));

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "SETUP_CODE_INVALID",
      message: "This setup link is no longer valid — run `./awesomic setup` for a new one",
    });
    expect((await pool.query("SELECT 1 FROM users")).rowCount).toBe(0);
  });

  test("the right code creates a verified admin with a workspace and signs them in, with no mail sender", async () => {
    const { api, code } = await freshInstall();
    const res = await post(api, "/auth/install", owner(code));

    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie") ?? "").toContain("=");
    const user = (
      await pool.query<{ role: string; email_verified: boolean; team_id: string | null }>(
        "SELECT role, email_verified, team_id FROM users WHERE email = 'owner@example.test'",
      )
    ).rows[0];
    expect(user).toMatchObject({ role: "admin", email_verified: true });
    expect(user?.team_id).toBeTruthy();

    const admission = await api("/auth/admission");
    expect((await admission.json()).install_required).toBe(false);
  });

  test("a used code is refused and sign-up opens normally once the owner exists", async () => {
    const { api, code } = await freshInstall();
    expect((await post(api, "/auth/install", owner(code))).status).toBe(201);

    const reuse = await post(api, "/auth/install", { ...owner(code), email: "second@example.test" });
    expect(reuse.status).toBe(409);
    expect((await reuse.json()).code).toBe("INSTALL_DONE");
    expect((await pool.query("SELECT 1 FROM users")).rowCount).toBe(1);

    const register = await post(api, "/auth/register", {
      name: "Mate",
      email: "mate@example.test",
      password: "MatePass1!",
    });
    expect(register.status).not.toBe(409);
  });

  test("a bad email keeps the code alive so the owner can just fix the typo", async () => {
    const { api, code } = await freshInstall();
    expect((await post(api, "/auth/install", { ...owner(code), email: "not-an-email" })).status).toBe(400);
    expect((await post(api, "/auth/install", owner(code))).status).toBe(201);
  });

  test("a Studio that already has users (Production) is unchanged: no install, sign-up untouched", async () => {
    const { api: firstApi, code } = await freshInstall();
    expect((await post(firstApi, "/auth/install", owner(code))).status).toBe(201);

    const { api } = await freshInstall(); // a reboot with users never arms install
    expect((await (await api("/auth/admission")).json()).install_required).toBe(false);
    const install = await post(api, "/auth/install", owner(code));
    expect(install.status).toBe(409);
    expect((await install.json()).code).toBe("INSTALL_DONE");

    const withoutState = await bootServer(undefined);
    expect((await (await withoutState("/auth/admission")).json()).install_required).toBe(false);
    expect((await post(withoutState, "/auth/install", owner(code))).status).toBe(409);
  });
});
