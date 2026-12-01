import { afterEach, describe, expect, test } from "bun:test";
import { hashPassword } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAuthHandlers } from "../auth.ts";

const originalFetch = globalThis.fetch;
const keys = ["SKIP_EMAIL_VERIFICATION", "MAILTRAP_API_KEY", "MAILTRAP_API_URL"] as const;
const originalEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const passwordHash = await hashPassword("CorrectPassword1!");
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of keys) process.env[key] = originalEnv[key] ?? "";
});

function setup(options: { cooldown?: boolean; rejected?: boolean; configured?: boolean } = {}) {
  process.env.SKIP_EMAIL_VERIFICATION = "false";
  process.env.MAILTRAP_API_KEY = options.configured === false ? "" : "synthetic-test-token";
  process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
  const messages: Array<{ text: string; to: Array<{ email: string }> }> = [];
  const claims: unknown[][] = [];
  globalThis.fetch = (async (_url, init) => {
    messages.push(JSON.parse(String(init?.body)));
    return options.rejected ? new Response("rejected", { status: 422 }) : Response.json({ success: true });
  }) as typeof fetch;
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("SELECT id, email, name, password_hash"))
        return {
          rows: [
            {
              id: "22222222-2222-4222-8222-222222222222",
              email: "teammate@example.com",
              name: "Teammate",
              password_hash: passwordHash,
              email_verified: false,
            },
          ],
        };
      if (sql.includes("UPDATE users") && sql.includes("verification_token")) {
        claims.push(params);
        return { rows: options.cooldown ? [] : [{ verification_token: params[1] }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
  const login = (password = "CorrectPassword1!") =>
    createAuthHandlers(pool).handleLogin(
      new Request("https://studio.example.com/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: "teammate@example.com", password }),
      }),
    );
  return { login, messages, claims };
}

describe("missing verification email on sign-in", () => {
  test("correct password sends a fresh link but never grants a session", async () => {
    const { login, messages, claims } = setup();
    await expect(login()).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining("new confirmation link"),
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.to).toEqual([{ email: "teammate@example.com" }]);
    expect(messages[0]?.text).toContain(`/verify-email?token=${claims[0]?.[1]}`);
  });
  test("wrong password cannot send an email or rotate the token", async () => {
    const { login, messages, claims } = setup();
    await expect(login("WrongPassword1!")).rejects.toMatchObject({ statusCode: 401 });
    expect(messages).toHaveLength(0);
    expect(claims).toHaveLength(0);
  });
  test("a recent request does not flood the inbox", async () => {
    const { login, messages } = setup({ cooldown: true });
    await expect(login()).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("one minute") });
    expect(messages).toHaveLength(0);
  });
  test("delivery failure is reported honestly and never grants access", async () => {
    const { login } = setup({ rejected: true });
    await expect(login()).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("couldn't send") });
  });
  test("missing mail configuration does not rotate a usable token", async () => {
    const { login, claims } = setup({ configured: false });
    await expect(login()).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("couldn't send") });
    expect(claims).toHaveLength(0);
  });
});
