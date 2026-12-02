import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { issueSigninCode, SIGNIN_CODE_TTL_MS } from "@/auth/signin-code.ts";
import { WorkerError } from "@/shared/errors.ts";
import {
  CREDENTIALS_PATH,
  createSetCredentialsHandler,
  createSigninCodeHandler,
  SIGNIN_CODE_PATH,
} from "../auth-first-run.ts";
import { parseInstallOwner } from "../auth-install.ts";

const PLACEHOLDER = "owner@0b7c3a52-5d0e-4f0e-9c1a-0d6f8e2b4a11.invalid";
const ISSUED_AT = Date.parse("2026-12-02T10:00:00Z");

const post = (path: string, body: unknown) =>
  new Request(`https://studio.example.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkerError) return { status: error.statusCode, code: error.code, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("POST /auth/install body", () => {
  test("the setup code alone claims the Studio for the setup-link owner", () => {
    expect(parseInstallOwner({ setup_code: "AB12-CD34-EF56" })).toEqual({ kind: "setup_link_owner" });
  });

  test("any owner detail keeps the full form body, so it is validated as before", () => {
    expect(parseInstallOwner({ setup_code: "x", name: "Ada", email: "a@b.test", password: "pw" })).toEqual({
      name: "Ada",
      email: "a@b.test",
      password: "pw",
    });
    expect(parseInstallOwner({ setup_code: "x", email: "a@b.test" })).toEqual({
      name: "",
      email: "a@b.test",
      password: "",
    });
  });
});

describe(`POST ${SIGNIN_CODE_PATH}`, () => {
  let root: string;
  let codePath: string;
  let signedIn: string[];

  beforeEach(() => {
    root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "signin-route-"));
    codePath = join(root, "signin-code");
    signedIn = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function handler(now: number, admins: string[] = ["admin-1"]) {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: admins.map((id) => ({ id })) };
      },
    };
    const handle = createSigninCodeHandler({
      pool: pool as never,
      codePath,
      now: () => now,
      issueSession: async (_req, userId) => {
        signedIn.push(userId);
        return new Response(JSON.stringify({ user: { id: userId } }), { status: 200 });
      },
    });
    return { handle, queries };
  }

  test("the right code signs in the first platform admin once", async () => {
    const code = await issueSigninCode({ codePath, now: () => ISSUED_AT });
    const { handle, queries } = handler(ISSUED_AT + 60_000);

    expect((await handle(post(SIGNIN_CODE_PATH, { code }))).status).toBe(200);
    expect(signedIn).toEqual(["admin-1"]);
    expect(queries[0]).toContain("role = 'admin'");
    expect(queries[0]).toContain("ORDER BY created_at ASC");

    const reuse = await refusal(handle(post(SIGNIN_CODE_PATH, { code })));
    expect(reuse).toMatchObject({ status: 403, code: "SIGNIN_CODE_INVALID" });
    expect(reuse.message).toContain("No problem");
    expect(signedIn).toEqual(["admin-1"]);
  });

  test("a wrong or expired code is refused with 403 and signs no one in", async () => {
    const code = await issueSigninCode({ codePath, now: () => ISSUED_AT });
    expect(await refusal(handler(ISSUED_AT).handle(post(SIGNIN_CODE_PATH, { code: "AAAA-BBBB-CCCC" })))).toMatchObject({
      status: 403,
      code: "SIGNIN_CODE_INVALID",
    });
    expect(
      await refusal(handler(ISSUED_AT + SIGNIN_CODE_TTL_MS + 1).handle(post(SIGNIN_CODE_PATH, { code }))),
    ).toMatchObject({ status: 403, code: "SIGNIN_CODE_INVALID" });
    expect(signedIn).toEqual([]);
  });

  test("with no admin to sign in, a valid code is still refused", async () => {
    const code = await issueSigninCode({ codePath, now: () => ISSUED_AT });
    expect(await refusal(handler(ISSUED_AT, []).handle(post(SIGNIN_CODE_PATH, { code })))).toMatchObject({
      status: 403,
    });
    expect(signedIn).toEqual([]);
  });
});

describe(`POST ${CREDENTIALS_PATH}`, () => {
  const ctx = { userId: "owner-1", email: PLACEHOLDER, name: "Owner", userRole: "admin" } as AuthContext;

  function fakeDb(user: { email: string; has_password: boolean }, options: { taken?: boolean; raced?: boolean } = {}) {
    const statements: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        if (sql.startsWith("SELECT email, password_hash IS NOT NULL")) return { rows: [user] };
        if (sql.startsWith("SELECT 1 FROM users WHERE email")) return { rows: options.taken ? [{}] : [] };
        if (sql.trim().startsWith("UPDATE users")) return { rows: options.raced ? [] : [{ id: ctx.userId }] };
        return { rows: [] };
      },
    };
    return { db: db as never, statements };
  }

  const body = { email: " Ada@Example.TEST ", password: "OwnerPass1!" };

  test("sets a lowercased email and a hashed password while the owner still has the placeholder", async () => {
    const { db, statements } = fakeDb({ email: PLACEHOLDER, has_password: false });
    const res = await createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, body), ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "ada@example.test", email_placeholder: false });
    const update = statements.find((s) => s.sql.trim().startsWith("UPDATE users"))!;
    expect(update.sql).toContain("email_verified = TRUE");
    expect(update.sql).toContain("password_hash IS NULL");
    expect(update.params[1]).toBe("ada@example.test");
    expect(update.params[2]).not.toBe(body.password);
    expect(update.params[3]).toBe(PLACEHOLDER);
  });

  test.each([
    ["the account already has a password", { email: PLACEHOLDER, has_password: true }],
    ["the email is already real", { email: "ada@example.test", has_password: false }],
  ])("answers 409 when %s, before reading the body's fields", async (_label, user) => {
    const { db, statements } = fakeDb(user);
    expect(await refusal(createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, body), ctx))).toMatchObject({
      status: 409,
      code: "CREDENTIALS_ALREADY_SET",
    });
    expect(statements.some((s) => s.sql.trim().startsWith("UPDATE"))).toBe(false);
  });

  test("answers 409 when another request set them first", async () => {
    const { db } = fakeDb({ email: PLACEHOLDER, has_password: false }, { raced: true });
    expect(await refusal(createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, body), ctx))).toMatchObject({
      status: 409,
      code: "CREDENTIALS_ALREADY_SET",
    });
  });

  test("answers 409 EMAIL_TAKEN when another account has that email", async () => {
    const { db } = fakeDb({ email: PLACEHOLDER, has_password: false }, { taken: true });
    expect(await refusal(createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, body), ctx))).toMatchObject({
      status: 409,
      code: "EMAIL_TAKEN",
    });
  });

  test.each([
    ["a bad email", { email: "not-an-email", password: "OwnerPass1!" }],
    ["another placeholder", { email: "me@x.invalid", password: "OwnerPass1!" }],
    ["a short password", { email: "ada@example.test", password: "short" }],
  ])("refuses %s like the first-admin form", async (_label, input) => {
    const { db } = fakeDb({ email: PLACEHOLDER, has_password: false });
    expect(await refusal(createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, input), ctx))).toMatchObject({
      status: 400,
    });
  });

  test("support staff impersonating the owner cannot set their credentials", async () => {
    const { db, statements } = fakeDb({ email: PLACEHOLDER, has_password: false });
    expect(
      await refusal(
        createSetCredentialsHandler(db)(post(CREDENTIALS_PATH, body), { ...ctx, impersonatedByUserId: "staff" }),
      ),
    ).toMatchObject({ status: 403 });
    expect(statements).toHaveLength(0);
  });
});
