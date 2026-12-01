import { describe, expect, test } from "bun:test";
import { type KeychainResolvableRow, resolveEffectiveEntries } from "../resolve.ts";

const PROJECT = "project-1";
const OTHER_PROJECT = "project-2";
const TEAM = "team-1";
const OTHER_TEAM = "team-2";
const USER = "user-1";
const OTHER_USER = "user-2";

type Row = KeychainResolvableRow & { id: string };

function row(id: string, scope_type: string, scope_id: string, name: string, extra: Partial<Row> = {}): Row {
  return { id, scope_type, scope_id, team_id: TEAM, name, sealed: false, ...extra };
}

const scope = { projectId: PROJECT, userId: USER, teamId: TEAM };

describe("resolveEffectiveEntries", () => {
  test("Project > User > Team, with the unused scopes listed as shadowed", () => {
    const result = resolveEffectiveEntries(
      [
        row("t", "team", TEAM, "SHARED_KEY"),
        row("u", "user", USER, "SHARED_KEY"),
        row("p", "project", PROJECT, "SHARED_KEY"),
        row("t2", "team", TEAM, "TEAM_ONLY_KEY"),
        row("u2", "user", USER, "MINE_KEY"),
        row("t3", "team", TEAM, "MINE_KEY"),
      ],
      scope,
    );
    expect(result.effective.map(({ name, entry, shadowed }) => [name, entry.id, shadowed])).toEqual([
      ["MINE_KEY", "u2", ["team"]],
      ["SHARED_KEY", "p", ["user", "team"]],
      ["TEAM_ONLY_KEY", "t2", []],
    ]);
    expect(result.dropped).toEqual([]);
  });

  test("other projects, other teams and other people's personal keys never apply", () => {
    const result = resolveEffectiveEntries(
      [
        row("p2", "project", OTHER_PROJECT, "A_KEY"),
        row("t2", "team", OTHER_TEAM, "B_KEY"),
        row("u2", "user", OTHER_USER, "C_KEY"),
        row("cross", "user", USER, "D_KEY", { team_id: OTHER_TEAM }),
        row("odd", "task", PROJECT, "E_KEY"),
      ],
      scope,
    );
    expect(result.effective).toEqual([]);
  });

  test("a turn no person sent gets project and team keys only", () => {
    const result = resolveEffectiveEntries(
      [row("u", "user", USER, "MINE"), row("p", "project", PROJECT, "P_KEY"), row("t", "team", TEAM, "T_KEY")],
      { ...scope, userId: null },
    );
    expect(result.effective.map((entry) => entry.name)).toEqual(["P_KEY", "T_KEY"]);
  });

  test("a sealed personal key is ignored", () => {
    const result = resolveEffectiveEntries([row("u", "user", USER, "MINE", { sealed: true })], scope);
    expect(result.effective).toEqual([]);
  });

  test("stored names the policy no longer admits are dropped and reported", () => {
    const result = resolveEffectiveEntries(
      [
        row("p", "project", PROJECT, "OPENAI_API_KEY"),
        row("t", "team", TEAM, "LD_PRELOAD"),
        row("ok", "team", TEAM, "STRIPE_KEY"),
      ],
      scope,
    );
    expect(result.effective.map((entry) => entry.name)).toEqual(["STRIPE_KEY"]);
    expect(result.dropped).toEqual([
      { name: "LD_PRELOAD", reason: "reserved_name" },
      { name: "OPENAI_API_KEY", reason: "engine_reserved_name" },
    ]);
  });

  test("a stored shared row without a credential suffix is dropped; a personal one is kept", () => {
    const result = resolveEffectiveEntries(
      [
        row("p", "project", PROJECT, "XDG_CONFIG_HOME"),
        row("t", "team", TEAM, "MAX_THINKING_TOKENS"),
        row("p2", "project", PROJECT, "FOO"),
        row("u", "user", USER, "FOO"),
        row("ok", "project", PROJECT, "DATABASE_URL"),
      ],
      scope,
    );
    expect(result.effective.map(({ name, entry }) => [name, entry.id])).toEqual([
      ["DATABASE_URL", "ok"],
      ["FOO", "u"],
    ]);
    expect(result.dropped).toEqual([
      { name: "MAX_THINKING_TOKENS", reason: "invalid_name" },
      { name: "XDG_CONFIG_HOME", reason: "reserved_name" },
    ]);
  });
});
