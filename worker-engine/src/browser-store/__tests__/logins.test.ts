import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { encryptBrowserLogin } from "../crypto.ts";
import {
  BROWSER_START_LOGIN_BUDGET,
  loadLoginsForStart,
  type StartLoginCandidate,
  selectLoginsForStart,
} from "../logins.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const TEAMMATE = "33333333-3333-4333-8333-333333333333";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function candidates(count: number, shared: boolean, from: number, bytes = 1_000): StartLoginCandidate[] {
  return Array.from({ length: count }, (_, i) => ({ id: id(from + i), shared, bytes, updated_at: at(from + i) }));
}

describe("selectLoginsForStart", () => {
  test("everything is kept when it fits", () => {
    const all = [...candidates(3, true, 0), ...candidates(3, false, 10)];
    expect(selectLoginsForStart(all).size).toBe(6);
  });

  test("past the count, shared logins get half, the person's own the rest, newest first", () => {
    const shared = candidates(600, true, 0);
    const own = candidates(600, false, 1_000);
    const kept = selectLoginsForStart([...shared, ...own]);
    expect(kept.size).toBe(BROWSER_START_LOGIN_BUDGET.count);
    const keptShared = shared.filter((login) => kept.has(login.id));
    const keptOwn = own.filter((login) => kept.has(login.id));
    expect(keptShared).toHaveLength(BROWSER_START_LOGIN_BUDGET.count / 2);
    expect(keptOwn).toHaveLength(BROWSER_START_LOGIN_BUDGET.count / 2);
    // The newest of each side.
    expect(keptShared.map((login) => login.id)).toContain(id(599));
    expect(keptShared.map((login) => login.id)).not.toContain(id(0));
    expect(keptOwn.map((login) => login.id)).toContain(id(1_599));
  });

  test("one big import of the person's own cannot crowd out the logins shared with them", () => {
    const shared = candidates(5, true, 0);
    const own = candidates(1_000, false, 100);
    const kept = selectLoginsForStart([...shared, ...own]);
    for (const login of shared) expect(kept.has(login.id)).toBe(true);
    expect(kept.size).toBe(BROWSER_START_LOGIN_BUDGET.count);
  });

  test("what one side leaves unused goes to the other", () => {
    const kept = selectLoginsForStart([...candidates(600, true, 0), ...candidates(2, false, 1_000)]);
    expect(kept.size).toBe(BROWSER_START_LOGIN_BUDGET.count);
  });

  test("the byte budget holds too; a login too big to fit is skipped, smaller older ones still go", () => {
    const budget = { count: 100, bytes: 10_000 };
    const huge = { id: id(1), shared: false, bytes: 20_000, updated_at: at(50) };
    const small = candidates(4, false, 10, 2_000);
    const kept = selectLoginsForStart([huge, ...small], budget);
    expect(kept.has(huge.id)).toBe(false);
    expect(kept.size).toBe(4);
    const bytes = [huge, ...small].filter((login) => kept.has(login.id)).reduce((sum, login) => sum + login.bytes, 0);
    expect(bytes).toBeLessThanOrEqual(budget.bytes);
  });
});

describe("loadLoginsForStart", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
    else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
  });

  test("decrypts only the logins that fit one start, and says how many it left out", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => {
      const owner = i % 2 === 0 ? ME : TEAMMATE;
      const scope = owner === ME ? { scope_type: "user", scope_id: ME } : { scope_type: "project", scope_id: PROJECT };
      const site = `site${i}.example.com`;
      const cookies = [{ name: "sid", value: `v${i}`, domain: `.${site}`, path: "/", httpOnly: true, secure: true }];
      const value_ciphertext = encryptBrowserLogin(
        { id: id(i), scopeType: scope.scope_type, scopeId: scope.scope_id, site },
        Buffer.from(JSON.stringify(cookies)),
      );
      return { id: id(i), ...scope, owner_user_id: owner, site, cookie_count: 1, updated_at: at(i), value_ciphertext };
    });
    const queries: string[] = [];
    const db = {
      async query(sql: string, params: unknown[]) {
        queries.push(sql);
        if (sql.includes("octet_length")) {
          return {
            rows: rows.map(({ value_ciphertext, ...row }) => ({ ...row, value_bytes: value_ciphertext.length })),
          };
        }
        const wanted = new Set(params[0] as string[]);
        return { rows: rows.filter((row) => wanted.has(row.id)) };
      },
    } as unknown as PgPool;
    const logins = await loadLoginsForStart(db, { projectId: PROJECT, userId: ME });
    expect(logins).toHaveLength(BROWSER_START_LOGIN_BUDGET.count);
    expect(logins.filter((login) => login.shared)).toHaveLength(BROWSER_START_LOGIN_BUDGET.count / 2);
    expect(JSON.stringify(logins).length).toBeLessThan(BROWSER_START_LOGIN_BUDGET.bytes);
    expect(queries).toHaveLength(2);
  });
});
