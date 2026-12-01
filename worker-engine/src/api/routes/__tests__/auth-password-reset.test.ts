import { afterEach, describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createAuthHandlers } from "../auth.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";
const EMAIL = "member@example.test";

type QueryResult = { rows: unknown[]; rowCount?: number };
type QueryHandler = {
  match: (sql: string) => boolean;
  result: QueryResult | ((params: unknown[]) => QueryResult);
};

function resetReq(email = EMAIL): Request {
  return new Request("https://studio.example.com/auth/password-reset/request", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

function makePool(handlers: QueryHandler[]): { pool: PgPool; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ sql: text, params });
      for (const handler of handlers) {
        if (handler.match(text)) {
          return typeof handler.result === "function" ? handler.result(params) : handler.result;
        }
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  } as unknown as PgPool;

  return { pool, calls };
}

const originalFetch = globalThis.fetch;
const originalEnv = {
  MAILTRAP_API_KEY: process.env.MAILTRAP_API_KEY,
  MAILTRAP_FROM_NAME: process.env.MAILTRAP_FROM_NAME,
  MAILTRAP_API_URL: process.env.MAILTRAP_API_URL,
  PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
  PASSWORD_RESET_URL: process.env.PASSWORD_RESET_URL,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function configureMailtrap(): void {
  process.env.MAILTRAP_API_KEY = "token";
  process.env.MAILTRAP_FROM_NAME = "Awesomic";
  process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
  process.env.PUBLIC_APP_URL = "https://studio.example.com";
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv();
});

describe("POST /auth/password-reset/request", () => {
  test("updates the reset token by verified user id before sending email", async () => {
    configureMailtrap();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    const { pool, calls } = makePool([
      {
        match: (sql) => sql.includes("SELECT id, email") && sql.includes("FROM users"),
        result: { rows: [{ id: USER_ID, email: EMAIL }], rowCount: 1 },
      },
      {
        match: (sql) => sql.includes("UPDATE users") && sql.includes("verification_token"),
        result: (params) => ({ rows: [{ id: params[0] }], rowCount: 1 }),
      },
    ]);

    const res = await createAuthHandlers(pool).handlePasswordResetRequest(resetReq());
    const body = (await res.json()) as { message: string; resetUrl?: string };

    expect(res.status).toBe(200);
    expect(body.message).toContain("password reset");
    expect(requests).toHaveLength(1);

    const selectCall = calls.find((call) => call.sql.includes("SELECT id, email"));
    expect(selectCall?.params).toEqual([EMAIL]);

    const updateCall = calls.find((call) => call.sql.includes("UPDATE users"));
    expect(updateCall?.sql).toContain("WHERE id = $1");
    expect(updateCall?.params[0]).toBe(USER_ID);
    expect(updateCall?.params[0]).not.toBe(EMAIL);

    const emailBody = JSON.parse(String(requests[0]?.init.body));
    expect(emailBody.to).toEqual([{ email: EMAIL }]);
    expect(emailBody.text).toContain("https://studio.example.com/login?reset_token=");
  });

  test("a repeat request within the minute sends no second email and answers the same", async () => {
    configureMailtrap();
    const requests: string[] = [];
    globalThis.fetch = (async (url) => {
      requests.push(String(url));
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    const { pool, calls } = makePool([
      {
        match: (sql) => sql.includes("SELECT id, email") && sql.includes("FROM users"),
        result: { rows: [{ id: USER_ID, email: EMAIL }], rowCount: 1 },
      },
      {
        // The account's last reset token is still inside the interval: the guarded update matches nothing.
        match: (sql) => sql.includes("UPDATE users") && sql.includes("verification_token"),
        result: { rows: [], rowCount: 0 },
      },
    ]);

    const res = await createAuthHandlers(pool).handlePasswordResetRequest(resetReq());
    const body = (await res.json()) as { message: string; resetUrl?: string };

    expect(res.status).toBe(200);
    expect(body.message).toContain("password reset");
    expect(body.resetUrl).toBeUndefined();
    expect(requests).toEqual([]);
    const update = calls.find((call) => call.sql.includes("UPDATE users"));
    expect(update?.sql).toContain("verification_token_created_at <= NOW() - ($3 * INTERVAL '1 second')");
    expect(update?.params[2]).toBe(60);
  });

  test("uses dedicated password reset URL when configured", async () => {
    configureMailtrap();
    process.env.PUBLIC_APP_URL = "https://studio.example.com";
    process.env.PASSWORD_RESET_URL = "https://accounts.example.com/recover-password";

    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    const { pool } = makePool([
      {
        match: (sql) => sql.includes("SELECT id, email") && sql.includes("FROM users"),
        result: { rows: [{ id: USER_ID, email: EMAIL }], rowCount: 1 },
      },
      {
        match: (sql) => sql.includes("UPDATE users") && sql.includes("verification_token"),
        result: (params) => ({ rows: [{ id: params[0] }], rowCount: 1 }),
      },
    ]);

    const res = await createAuthHandlers(pool).handlePasswordResetRequest(resetReq());

    expect(res.status).toBe(200);
    expect(requests).toHaveLength(1);
    const emailBody = JSON.parse(String(requests[0]?.init.body));
    expect(emailBody.text).toContain("https://accounts.example.com/recover-password?reset_token=");
    expect(emailBody.text).not.toContain("https://studio.example.com/login?reset_token=");
  });

  test("normalizes configured placeholder reset URLs", async () => {
    configureMailtrap();
    process.env.PUBLIC_APP_URL = "https://studio.example.com";
    process.env.PASSWORD_RESET_URL = "/recover/{token}";

    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    const { pool, calls } = makePool([
      {
        match: (sql) => sql.includes("SELECT id, email") && sql.includes("FROM users"),
        result: { rows: [{ id: USER_ID, email: EMAIL }], rowCount: 1 },
      },
      {
        match: (sql) => sql.includes("UPDATE users") && sql.includes("verification_token"),
        result: (params) => ({ rows: [{ id: params[0] }], rowCount: 1 }),
      },
    ]);

    const res = await createAuthHandlers(pool).handlePasswordResetRequest(resetReq());

    expect(res.status).toBe(200);
    expect(requests).toHaveLength(1);
    const token = calls.find((call) => call.sql.includes("UPDATE users"))?.params[1];
    expect(typeof token).toBe("string");
    const emailBody = JSON.parse(String(requests[0]?.init.body));
    expect(emailBody.text).toContain(`https://studio.example.com/recover/${token}`);
    expect(emailBody.text).not.toContain("reset_token=");
  });
});
