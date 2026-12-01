import { describe, expect, test } from "bun:test";
import { isForeignKeyViolation, isTransientDbError, withDbRetry } from "../db-retry.ts";

function pgErr(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`pg error ${code}`), { code, ...extra });
}

describe("isTransientDbError", () => {
  test("true for transient SQLSTATE connection codes", () => {
    for (const code of ["08000", "08003", "08006", "57P01", "57P03"]) {
      expect(isTransientDbError(pgErr(code))).toBe(true);
    }
  });

  test("true for the pool connection-timeout message (the prod failure mode)", () => {
    expect(isTransientDbError(new Error("Connection terminated due to connection timeout"))).toBe(true);
    expect(isTransientDbError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isTransientDbError(new Error("read ECONNRESET"))).toBe(true);
  });

  test("false for data/constraint errors that retrying can never fix", () => {
    expect(isTransientDbError(pgErr("23503"))).toBe(false); // FK violation
    expect(isTransientDbError(pgErr("23505"))).toBe(false); // unique violation
    expect(isTransientDbError(new Error("syntax error at or near"))).toBe(false);
  });

  test("false for null / undefined / non-error", () => {
    expect(isTransientDbError(null)).toBe(false);
    expect(isTransientDbError(undefined)).toBe(false);
    expect(isTransientDbError("oops")).toBe(false);
  });
});

describe("isForeignKeyViolation", () => {
  test("true for SQLSTATE 23503", () => {
    expect(isForeignKeyViolation(pgErr("23503"))).toBe(true);
  });

  test("matches a named constraint when one is requested", () => {
    expect(
      isForeignKeyViolation(
        pgErr("23503", { constraint: "agent_messages_parent_id_fkey" }),
        "agent_messages_parent_id_fkey",
      ),
    ).toBe(true);
    expect(
      isForeignKeyViolation(pgErr("23503", { constraint: "some_other_fkey" }), "agent_messages_parent_id_fkey"),
    ).toBe(false);
  });

  test("false for non-FK errors", () => {
    expect(isForeignKeyViolation(pgErr("23505"))).toBe(false);
    expect(isForeignKeyViolation(null)).toBe(false);
  });
});

describe("withDbRetry", () => {
  test("returns the value on first success without retrying", async () => {
    let calls = 0;
    const out = await withDbRetry(async () => {
      calls++;
      return "ok";
    });
    expect(out).toBe("ok");
    expect(calls).toBe(1);
  });

  test("retries a transient error then succeeds", async () => {
    let calls = 0;
    const out = await withDbRetry(
      async () => {
        calls++;
        if (calls < 3) throw pgErr("08006");
        return "recovered";
      },
      { baseDelayMs: 0 },
    );
    expect(out).toBe("recovered");
    expect(calls).toBe(3);
  });

  test("does not retry a non-transient error", async () => {
    let calls = 0;
    await expect(
      withDbRetry(
        async () => {
          calls++;
          throw pgErr("23503");
        },
        { baseDelayMs: 0 },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  test("gives up after the attempt budget and rethrows the last error", async () => {
    let calls = 0;
    await expect(
      withDbRetry(
        async () => {
          calls++;
          throw pgErr("57P01");
        },
        { attempts: 4, baseDelayMs: 0 },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(4);
  });
});
