import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as authHelpers from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError, WorkerError } from "@/shared/index.ts";
import { createAuthHandlers, INVITE_TOKEN_FIELD, type RegisterResponseFloor, VERIFY_INVITE_PARAM } from "../auth.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";

type QueryResult = { rows: unknown[]; rowCount?: number };
type QueryHandler = {
  match: (sql: string) => boolean;
  result: QueryResult | ((params: unknown[]) => QueryResult);
};

function registerReq(email = "signup-route@example.com", extra: Record<string, unknown> = {}): Request {
  return new Request("http://app.test/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password: "StrongPass1!",
      name: "Signup Route",
      ...extra,
    }),
  });
}

/** The transaction statements around the account's creation (`handleRegister`). */
const TRANSACTION_STATEMENTS = new Set(["BEGIN", "COMMIT", "ROLLBACK"]);

function makePool(handlers: QueryHandler[]): { pool: PgPool; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = async (text: string, params: unknown[] = []) => {
    calls.push({ sql: text, params });
    if (TRANSACTION_STATEMENTS.has(text)) return { rows: [], rowCount: 0 };
    for (const handler of handlers) {
      if (handler.match(text)) {
        return typeof handler.result === "function" ? handler.result(params) : handler.result;
      }
    }
    throw new Error(`Unexpected query: ${text}`);
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;

  return { pool, calls };
}

function registrationPool(): ReturnType<typeof makePool> {
  return makePool([
    {
      // The invitation a verify-later sign-up names, read only to label its marketing visitor link.
      match: (sql) => sql.includes("FROM invitations"),
      result: { rows: [], rowCount: 0 },
    },
    {
      match: (sql) => sql.includes("SELECT id FROM users WHERE email"),
      result: { rows: [], rowCount: 0 },
    },
    {
      match: (sql) => sql.includes("SELECT id FROM users WHERE LOWER(name)"),
      result: { rows: [], rowCount: 0 },
    },
    {
      match: (sql) => sql.includes("INSERT INTO users"),
      result: { rows: [{ id: USER_ID, email: "signup-route@example.com", name: "Signup Route" }], rowCount: 1 },
    },
    {
      match: (sql) => sql.includes("UPDATE users SET welcome_email_sent_at"),
      result: { rows: [], rowCount: 1 },
    },
    {
      match: (sql) => sql.includes("DELETE FROM users WHERE id"),
      result: { rows: [], rowCount: 1 },
    },
  ]);
}

const originalFetch = globalThis.fetch;
const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  SKIP_EMAIL_VERIFICATION: process.env.SKIP_EMAIL_VERIFICATION,
  MAILTRAP_API_KEY: process.env.MAILTRAP_API_KEY,
  MAILTRAP_FROM_NAME: process.env.MAILTRAP_FROM_NAME,
  MAILTRAP_API_URL: process.env.MAILTRAP_API_URL,
  PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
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
  process.env.SKIP_EMAIL_VERIFICATION = "false";
  process.env.MAILTRAP_API_KEY = "token";
  process.env.MAILTRAP_FROM_NAME = "Awesomic";
  process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
  process.env.PUBLIC_APP_URL = "https://studio.example.com";
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv();
});

describe("POST /auth/register — signup email contract", () => {
  test("invite-only admission rejects ordinary signup before any database query", async () => {
    const { pool, calls } = makePool([]);
    await expect(
      createAuthHandlers(pool, undefined, { internalAdmissionMode: "invite-only" }).handleRegister(registerReq()),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(calls).toHaveLength(0);
  });

  test("lets teammates register with the same display name", async () => {
    configureMailtrap();
    globalThis.fetch = (async () => Response.json({ success: true })) as unknown as typeof fetch;
    const { pool } = makePool([
      { match: (sql) => sql.includes("WHERE email"), result: { rows: [] } },
      { match: (sql) => sql.includes("LOWER(name)"), result: { rows: [{ id: "another-user" }] } },
      {
        match: (sql) => sql.includes("INSERT INTO users"),
        result: { rows: [{ id: USER_ID, email: "signup-route@example.com", name: "Avery" }] },
      },
      { match: (sql) => sql.includes("UPDATE users SET welcome_email_sent_at"), result: { rows: [] } },
    ]);
    const response = await createAuthHandlers(pool).handleRegister(registerReq(undefined, { name: "Avery" }));
    expect(response.status).toBe(201);
    expect((await response.json()).user.name).toBe("Avery");
  });

  test("sends the verification email before returning a successful signup", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    configureMailtrap();
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    const { pool, calls } = registrationPool();
    const res = await createAuthHandlers(pool).handleRegister(registerReq());

    expect(res.status).toBe(201);
    expect(requests).toHaveLength(1);
    expect(calls.some((call) => call.sql.includes("UPDATE users SET welcome_email_sent_at"))).toBe(true);

    const body = JSON.parse(String(requests[0]?.init.body));
    expect(body.to).toEqual([{ email: "signup-route@example.com" }]);
    expect(body.subject).toBe("Confirm your Awesomic email");
    expect(body.html).toContain("https://studio.example.com/verify-email?token=");
    expect(body.text).toContain("https://studio.example.com/verify-email?token=");
    // Rebranded body copy — guard against regressing to "Awesomic Studio".
    expect(body.html).toContain("Welcome to Awesomic");
    expect(body.text).toContain("Welcome to Awesomic");
    expect(body.html).not.toContain("Awesomic Studio");
    expect(body.text).not.toContain("Awesomic Studio");
  });

  test("names the invite with the keys the UI sends: `invite_token` on sign-up/sign-in, `invite` on verify", () => {
    // Mirrored by INVITE_TOKEN_FIELD and VERIFY_INVITE_PARAM in ui/src/api/auth.ts; a renamed key silently drops the invite.
    expect(INVITE_TOKEN_FIELD).toBe("invite_token");
    expect(VERIFY_INVITE_PARAM).toBe("invite");
  });

  test("a sign-up from an invite carries that invite in the verification link", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    configureMailtrap();
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;
    const invite = "6f1c2c0e-8d5b-4a7e-9a39-3f0a1b2c4d5e";

    const { pool } = registrationPool();
    const res = await createAuthHandlers(pool).handleRegister(
      registerReq("signup-route@example.com", { invite_token: invite }),
    );

    expect(res.status).toBe(201);
    const body = JSON.parse(String(requests[0]?.init.body));
    expect(body.text).toMatch(new RegExp(`/verify-email\\?token=[^&\\s]+&invite=${invite}`));
  });

  test("production signup refuses to create a user when delivery is not configured", async () => {
    process.env.NODE_ENV = "production";
    process.env.SKIP_EMAIL_VERIFICATION = "false";
    delete process.env.MAILTRAP_API_KEY;

    const { pool, calls } = makePool([
      {
        match: (sql) => sql.includes("SELECT id FROM users WHERE email"),
        result: { rows: [], rowCount: 0 },
      },
      {
        match: (sql) => sql.includes("SELECT id FROM users WHERE LOWER(name)"),
        result: { rows: [], rowCount: 0 },
      },
    ]);

    await expect(
      createAuthHandlers(pool).handleRegister(registerReq("missing-mail@example.com")),
    ).rejects.toMatchObject({
      code: "EMAIL_NOT_CONFIGURED",
      statusCode: 503,
    });
    expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(false);
  });

  test("production signup rolls back when the provider rejects the message", async () => {
    process.env.NODE_ENV = "production";
    configureMailtrap();
    globalThis.fetch = (async () => new Response("bad sender", { status: 422 })) as unknown as typeof fetch;

    const { pool, calls } = registrationPool();

    await expect(createAuthHandlers(pool).handleRegister(registerReq())).rejects.toBeInstanceOf(WorkerError);
    const deleteCall = calls.find((call) => call.sql.includes("DELETE FROM users WHERE id"));

    expect(deleteCall).toBeDefined();
    expect(deleteCall?.params).toEqual([USER_ID]);
  });

  test("an old, retired offer link still signs up normally and records no offer", async () => {
    process.env.SKIP_EMAIL_VERIFICATION = "false";
    const { pool, calls } = registrationPool();

    const res = await createAuthHandlers(pool).handleRegister(
      registerReq("signup-route@example.com", {
        signup_offer_code: "retired-offer",
        signup_offer_source_path: "/login?offer=retired-offer",
      }),
    );

    expect(res.status).toBe(201);
    expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("signup_offer"))).toBe(false);
  });
});

describe("POST /auth/register — phone boundary validation", () => {
  // phone is the 4th INSERT parameter: (email, password_hash, name, phone, ...)
  const PHONE_PARAM_INDEX = 3;

  test("persists a valid phone number", async () => {
    configureMailtrap();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: "email_1" }), { status: 200 })) as unknown as typeof fetch;

    const { pool, calls } = registrationPool();
    const res = await createAuthHandlers(pool).handleRegister(
      registerReq("signup-route@example.com", { phone: " +1 (415) 555-0100 " }),
    );

    expect(res.status).toBe(201);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO users"));
    expect(insert).toBeDefined();
    // Trimmed, stored verbatim (no reformatting of a lenient capture-only field).
    expect(insert?.params[PHONE_PARAM_INDEX]).toBe("+1 (415) 555-0100");
  });

  test("stores NULL when the phone is absent", async () => {
    configureMailtrap();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: "email_2" }), { status: 200 })) as unknown as typeof fetch;

    const { pool, calls } = registrationPool();
    const res = await createAuthHandlers(pool).handleRegister(registerReq());

    expect(res.status).toBe(201);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO users"));
    expect(insert?.params[PHONE_PARAM_INDEX]).toBeNull();
  });

  test("rejects an over-length phone without creating a user", async () => {
    configureMailtrap();
    const { pool, calls } = registrationPool();
    const overLong = "1".repeat(33); // > 32 chars

    await expect(
      createAuthHandlers(pool).handleRegister(registerReq("signup-route@example.com", { phone: overLong })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(false);
  });

  test("rejects a phone with disallowed characters without creating a user", async () => {
    configureMailtrap();
    const { pool, calls } = registrationPool();

    await expect(
      createAuthHandlers(pool).handleRegister(registerReq("signup-route@example.com", { phone: "555-CALL-NOW" })),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
    expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(false);
  });

  test("rejects a present non-string phone instead of silently dropping it", async () => {
    configureMailtrap();
    const { pool, calls } = registrationPool();

    // The legitimate client omits the field or sends a string; a JSON number
    // (or object/array) is malformed input that the client schema would reject.
    // The server must reject it too, not coerce it to NULL and accept the user.
    await expect(
      createAuthHandlers(pool).handleRegister(registerReq("signup-route@example.com", { phone: 5551234567 })),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
    expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(false);
  });

  test("stores NULL when the phone is explicitly null", async () => {
    configureMailtrap();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: "email_null" }), { status: 200 })) as unknown as typeof fetch;

    const { pool, calls } = registrationPool();
    // An explicit JSON null is treated as "not provided", same as an absent key.
    const res = await createAuthHandlers(pool).handleRegister(registerReq("signup-route@example.com", { phone: null }));

    expect(res.status).toBe(201);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO users"));
    expect(insert?.params[PHONE_PARAM_INDEX]).toBeNull();
  });
});

/** A fake clock for the register response floor: `sleep` records each wait and moves the clock by `stepOf(ms)`. */
function fakeFloor(ms = 1_000, stepOf: (ms: number) => number = (wait) => wait) {
  let now = 0;
  const sleeps: number[] = [];
  const floor: RegisterResponseFloor = {
    ms,
    now: () => now,
    sleep: async (wait) => {
      sleeps.push(wait);
      now += stepOf(wait);
    },
  };
  return { floor, sleeps, elapsed: () => now, advance: (by: number) => (now += by) };
}

/** A pool where the address is already registered: the lookup finds it, nothing else is expected. */
function registeredPool(): ReturnType<typeof makePool> {
  return makePool([
    { match: (sql) => sql.includes("SELECT id FROM users WHERE email"), result: { rows: [{ id: USER_ID }] } },
  ]);
}

function mailtrapOk(): void {
  configureMailtrap();
  globalThis.fetch = (async () => Response.json({ id: "email_1" })) as unknown as typeof fetch;
}

describe("POST /auth/register — a registered address answers like a new one", () => {
  test("same status and body for a new and a registered address (the id aside, a UUID in both)", async () => {
    mailtrapOk();
    const created = await createAuthHandlers(registrationPool().pool).handleRegister(registerReq());
    const registered = await createAuthHandlers(registeredPool().pool).handleRegister(registerReq());

    expect(registered.status).toBe(created.status);
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    const registeredBody = await registered.json();
    expect(registeredBody.user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect({ ...registeredBody, user: { ...registeredBody.user, id: USER_ID } }).toEqual(createdBody);
  });

  test("the password is hashed for a registered address too, before the lookup", async () => {
    mailtrapOk();
    const hash = spyOn(authHelpers, "hashPassword");
    try {
      const { pool, calls } = registeredPool();
      await createAuthHandlers(pool).handleRegister(registerReq());
      expect(hash).toHaveBeenCalledTimes(1);
      expect(hash.mock.calls[0]?.[0]).toBe("StrongPass1!");
      expect(calls.some((call) => call.sql.includes("INSERT INTO users"))).toBe(false);

      await createAuthHandlers(registrationPool().pool).handleRegister(registerReq());
      expect(hash).toHaveBeenCalledTimes(2);
    } finally {
      hash.mockRestore();
    }
  });
});

describe("POST /auth/register — response floor", () => {
  test("a new and a registered address both wait out the whole floor", async () => {
    mailtrapOk();
    for (const pool of [registrationPool().pool, registeredPool().pool]) {
      const clock = fakeFloor();
      const res = await createAuthHandlers(pool, undefined, { registerResponseFloor: clock.floor }).handleRegister(
        registerReq(),
      );
      expect(res.status).toBe(201);
      expect(clock.sleeps).toEqual([1_000]);
      expect(clock.elapsed()).toBe(1_000);
    }
  });

  test("waits only what the work left of the floor, and not at all once the work outlasts it", async () => {
    mailtrapOk();
    const partly = fakeFloor();
    const slowPool = (clock: ReturnType<typeof fakeFloor>, by: number) => {
      const { pool } = registeredPool();
      const query = pool.query.bind(pool);
      const slowQuery = async (...args: Parameters<typeof query>) => {
        clock.advance(by);
        return query(...args);
      };
      return { ...pool, query: slowQuery };
    };
    await createAuthHandlers(slowPool(partly, 400) as unknown as PgPool, undefined, {
      registerResponseFloor: partly.floor,
    }).handleRegister(registerReq());
    expect(partly.sleeps).toEqual([600]);

    const outlasted = fakeFloor();
    await createAuthHandlers(slowPool(outlasted, 1_500) as unknown as PgPool, undefined, {
      registerResponseFloor: outlasted.floor,
    }).handleRegister(registerReq());
    expect(outlasted.sleeps).toEqual([]);
  });

  test("a timer that fires early is waited again until the floor has really passed", async () => {
    mailtrapOk();
    const clock = fakeFloor(1_000, (wait) => (wait > 1 ? wait - 1 : wait));
    await createAuthHandlers(registeredPool().pool, undefined, { registerResponseFloor: clock.floor }).handleRegister(
      registerReq(),
    );
    expect(clock.sleeps).toEqual([1_000, 1]);
    expect(clock.elapsed()).toBe(1_000);
  });

  test("a body held back past the floor does not use it up: the floor starts once the body is read", async () => {
    mailtrapOk();
    for (const pool of [registrationPool().pool, registeredPool().pool]) {
      const clock = fakeFloor();
      const json = new TextEncoder().encode(
        JSON.stringify({ email: "signup-route@example.com", password: "StrongPass1!", name: "Signup Route" }),
      );
      // Everything but the last byte at once; the last byte arrives 5 s later on the floor's clock.
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(json.slice(0, -1));
            return;
          }
          clock.advance(5_000);
          controller.enqueue(json.slice(-1));
          controller.close();
        },
      });
      const req = new Request("http://app.test/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const res = await createAuthHandlers(pool, undefined, { registerResponseFloor: clock.floor }).handleRegister(req);
      expect(res.status).toBe(201);
      expect(clock.sleeps).toEqual([1_000]);
    }
  });

  test("a database failure still surfaces as an error, never a 201, after the floor", async () => {
    mailtrapOk();
    const dbDown = new Error("connection terminated");
    const { pool } = makePool([
      { match: (sql) => sql.includes("FROM invitations"), result: { rows: [] } },
      { match: (sql) => sql.includes("SELECT id FROM users WHERE email"), result: { rows: [] } },
      {
        match: (sql) => sql.includes("INSERT INTO users"),
        result: () => {
          throw dbDown;
        },
      },
    ]);
    const clock = fakeFloor();
    await expect(
      createAuthHandlers(pool, undefined, { registerResponseFloor: clock.floor }).handleRegister(registerReq()),
    ).rejects.toBe(dbDown);
    expect(clock.sleeps).toEqual([1_000]);
  });
});
