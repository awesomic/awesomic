import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE, RUNTIME_TOKEN_AUDIENCES } from "@/runtime/runtime-wire.ts";

const audiencesIn = (sql: string): string[] =>
  [...(/CHECK \(audience IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1] as string);

describe("320 runtime studio tools audience migration", () => {
  // `browser.browse` joined the audience list later (migration 491); 320 pins the list as of its own revision.
  const AUDIENCES_AT_320 = RUNTIME_TOKEN_AUDIENCES.filter(
    (audience) => audience !== RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE,
  );

  test("admits exactly the runtime audiences the worker issued at its revision", () => {
    const sql = readFileSync(new URL("./320-runtime-studio-tools-audience.sql", import.meta.url), "utf8");
    expect(audiencesIn(sql).sort()).toEqual([...AUDIENCES_AT_320].sort());
  });

  test("down migration drops studio tools tokens before restoring the narrower constraint", () => {
    const sql = readFileSync(new URL("./320-runtime-studio-tools-audience.down.sql", import.meta.url), "utf8");
    expect(sql.indexOf("DELETE FROM runtime_tokens WHERE audience = 'studio.tools'")).toBeLessThan(
      sql.indexOf("ADD CONSTRAINT"),
    );
    expect(audiencesIn(sql)).not.toContain("studio.tools");
    expect(audiencesIn(sql)).toHaveLength(AUDIENCES_AT_320.length - 1);
  });
});
