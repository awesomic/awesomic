/**
 * The team model allowlist. Every case here is a way this control could lock a
 * team out of its own product, which is the failure that matters more than a
 * bypass: a bypass costs money, an outage costs the working day.
 */

import { describe, expect, test } from "bun:test";
import {
  assertModelAllowedForTeam,
  isModelAllowedForTeam,
  isProviderAllowedForTeam,
  parseTeamModelAllowlist,
} from "../team-model-allowlist.ts";

describe("parseTeamModelAllowlist", () => {
  test("reads a real list of picker ids", () => {
    expect(parseTeamModelAllowlist(["claude-sonnet-5-5", "cursor/gemini-3.8-flash-high"])).toEqual([
      "claude-sonnet-5-5",
      "cursor/gemini-3.8-flash-high",
    ]);
  });

  test("an absent, empty or malformed value is no allowlist, never an empty one", () => {
    // The distinction the whole module turns on. An empty allowlist read as
    // "nothing is permitted" makes a cleared field an outage for the team.
    expect(parseTeamModelAllowlist(undefined)).toBeNull();
    expect(parseTeamModelAllowlist(null)).toBeNull();
    expect(parseTeamModelAllowlist([])).toBeNull();
    expect(parseTeamModelAllowlist("claude-sonnet-5-5")).toBeNull();
    expect(parseTeamModelAllowlist({ 0: "claude-sonnet-5-5" })).toBeNull();
    expect(parseTeamModelAllowlist(7)).toBeNull();
  });

  test("an entry naming a retired model also admits the model that replaced it", () => {
    // An owner who allowed Opus 5 allowed Opus; retiring the id must not lock
    // the team out of Opus 5.5 at admission while the picker still offers it.
    const allowlist = parseTeamModelAllowlist(["claude-opus-5", "claude-fable-5", "claude-sonnet-5-5"]);
    expect(allowlist).toEqual([
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-fable-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
    ]);
    expect(isModelAllowedForTeam(allowlist, "claude-opus-5-5")).toBe(true);
    expect(isModelAllowedForTeam(allowlist, "claude-fable-5-2")).toBe(true);
    // The widening goes one way only: allowing the new model never admits the old one.
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-opus-5-5"]), "claude-opus-5")).toBe(false);
  });

  test("a team that allowed only a retired Claude model is admitted to its successor", () => {
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-sonnet-5"]), "claude-sonnet-5-5")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-haiku-4-5"]), "claude-haiku-5-5")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-sonnet-5"]), "claude-haiku-5-5")).toBe(false);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-sonnet-5-5"]), "claude-sonnet-5")).toBe(false);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["claude-fable-5-1"]), "claude-fable-5-2")).toBe(true);
  });

  test("a team that allowed a retired Codex model is admitted to its successor", () => {
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.6-terra"]), "gpt-6.1-terra")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.3-codex"]), "gpt-6-luna")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-6.1-terra"]), "gpt-5.6-terra")).toBe(false);
  });

  test("a team that allowed Gemini 3.7 Flash is admitted to Gemini 3.8 Flash after Cursor dropped 3.7", () => {
    const allowlist = parseTeamModelAllowlist(["cursor/gemini-3.7-flash-high"]);
    expect(allowlist).toEqual(["cursor/gemini-3.7-flash-high", "cursor/gemini-3.8-flash-high"]);
    expect(isModelAllowedForTeam(allowlist, "cursor/gemini-3.8-flash-high")).toBe(true);
    expect(
      isModelAllowedForTeam(parseTeamModelAllowlist(["cursor/gemini-3.8-flash-high"]), "cursor/gemini-3.7-flash-high"),
    ).toBe(false);
  });

  test("a team that allowed only GLM 5.2 is admitted to GLM 5.3", () => {
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["z-ai/glm-5.2"]), "z-ai/glm-5.3")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["z-ai/glm-5.3"]), "z-ai/glm-5.2")).toBe(false);
  });

  test("a team that allowed only a retired Codex model is admitted to its successor", () => {
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.5"]), "gpt-6.1-sol")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.6-sol"]), "gpt-6.1-sol")).toBe(true);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.6-luna"]), "gpt-6-luna")).toBe(true);
    // Nothing broader: GPT-5.5 does not admit Luna, and the successor never admits the retired id.
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-5.5"]), "gpt-6-luna")).toBe(false);
    expect(isModelAllowedForTeam(parseTeamModelAllowlist(["gpt-6.1-sol"]), "gpt-5.5")).toBe(false);
  });

  test("blank and non-string entries are dropped, not treated as models", () => {
    expect(parseTeamModelAllowlist(["claude-sonnet-5-5", "", "   ", 42, null])).toEqual(["claude-sonnet-5-5"]);
  });

  test("a list of only junk is no allowlist rather than an empty one", () => {
    expect(parseTeamModelAllowlist(["", "  ", null])).toBeNull();
  });

  test("entries are trimmed and de-duplicated", () => {
    expect(parseTeamModelAllowlist([" claude-sonnet-5-5 ", "claude-sonnet-5-5"])).toEqual(["claude-sonnet-5-5"]);
  });
});

describe("isModelAllowedForTeam", () => {
  test("no allowlist permits everything, including an unnamed model", () => {
    expect(isModelAllowedForTeam(null, "claude-opus-5")).toBe(true);
    expect(isModelAllowedForTeam(null, undefined)).toBe(true);
  });

  test("a configured allowlist permits exactly its entries", () => {
    const allowlist = ["claude-sonnet-5-5", "cursor/gemini-3.8-flash-high"];

    expect(isModelAllowedForTeam(allowlist, "claude-sonnet-5-5")).toBe(true);
    expect(isModelAllowedForTeam(allowlist, "cursor/gemini-3.8-flash-high")).toBe(true);
    expect(isModelAllowedForTeam(allowlist, "claude-opus-5")).toBe(false);
  });

  test("matching is exact, never a near miss", () => {
    // `cursor/claude-fable-5-high` and `claude-fable-5-1` are different routes
    // at different prices. Prefix or fuzzy matching here would permit a model
    // the owner did not choose.
    const allowlist = ["claude-fable-5-1"];

    expect(isModelAllowedForTeam(allowlist, "cursor/claude-fable-5-high")).toBe(false);
    expect(isModelAllowedForTeam(allowlist, "claude-fable-5")).toBe(false);
    expect(isModelAllowedForTeam(allowlist, "CLAUDE-FABLE-5-1")).toBe(false);
  });

  test("an unnamed model is refused once an allowlist exists", () => {
    // The caller resolves the provider default before asking, so reaching here
    // with `undefined` means nothing was resolved — and permitting it would let
    // anyone bypass the allowlist by omitting the model.
    expect(isModelAllowedForTeam(["claude-sonnet-5-5"], undefined)).toBe(false);
  });
});

describe("assertModelAllowedForTeam", () => {
  test("permitted models pass silently", () => {
    expect(() => assertModelAllowedForTeam(["claude-sonnet-5-5"], "claude-sonnet-5-5")).not.toThrow();
    expect(() => assertModelAllowedForTeam(null, "claude-opus-5")).not.toThrow();
  });

  test("a refusal names the permitted models IN THE MESSAGE", () => {
    // `ValidationError.fields` never reaches the browser — nothing serializes
    // it and `ui/src/api/client.ts` reads only `message` — so the permitted set
    // has to be in the message or the person gets a dead end.
    expect(() => assertModelAllowedForTeam(["claude-sonnet-5-5", "claude-haiku-5-5"], "claude-opus-5")).toThrow(
      "This model is not one your team allows. Your team's owner permits: claude-sonnet-5-5, claude-haiku-5-5.",
    );
  });

  test("a long allowlist names every permitted model", () => {
    // An agent picks its next model from this refusal (run_agent, a chat it
    // creates). "and 1 more" hid the model it could have picked (prod 11-04).
    const allowlist = ["a", "b", "c", "d", "e", "f", "g", "h"];

    expect(() => assertModelAllowedForTeam(allowlist, "claude-opus-5")).toThrow(
      "Your team's owner permits: a, b, c, d, e, f, g, h.",
    );
  });

  test("a refusal names what a new turn can run, not retired or unknown ids beside them", () => {
    expect(() =>
      assertModelAllowedForTeam(["claude-opus-4-8[1m]", "claude-sonnet-5-5", "not-a-model"], "claude-fable-5-1"),
    ).toThrow("This model is not one your team allows. Your team's owner permits: claude-sonnet-5-5.");
  });

  test("an empty permit list says who can fix it instead of listing nothing", () => {
    // Reachable only through narrowing: a member restricted to models the team
    // no longer allows. The message must not read "your owner permits: " with
    // nothing after it.
    expect(() => assertModelAllowedForTeam([], "claude-opus-5")).toThrow(
      "Your team's owner has not allowed you any model. Ask them to allow one in the team's settings.",
    );
  });
});

describe("isProviderAllowedForTeam", () => {
  test("no allowlist permits every provider", () => {
    expect(isProviderAllowedForTeam(null, "claude")).toBe(true);
    expect(isProviderAllowedForTeam(null, "codex")).toBe(true);
  });

  test("an empty list — a member narrowed to nothing — permits no provider", () => {
    expect(isProviderAllowedForTeam([], "claude")).toBe(false);
    expect(isProviderAllowedForTeam([], "codex")).toBe(false);
  });

  test("a provider is permitted when the team allows any one of its selectable models", () => {
    const allowlist = parseTeamModelAllowlist(["claude-sonnet-5-5"]);
    expect(isProviderAllowedForTeam(allowlist, "claude")).toBe(true);
    expect(isProviderAllowedForTeam(allowlist, "codex")).toBe(false);
  });

  test("a Cursor route to a Claude model does not open the native Claude provider", () => {
    // A personal Claude login runs only native Claude rows; a cursor/ id is a
    // different provider even when the vendor model is the same.
    const allowlist = parseTeamModelAllowlist(["cursor/claude-opus-5-high"]);
    expect(isProviderAllowedForTeam(allowlist, "claude")).toBe(false);
    expect(isProviderAllowedForTeam(allowlist, "cursor")).toBe(true);
  });

  test("a retired id counts through its successor, and a replay-only id with no successor does not", () => {
    expect(isProviderAllowedForTeam(parseTeamModelAllowlist(["claude-opus-5"]), "claude")).toBe(true);
    expect(isProviderAllowedForTeam(parseTeamModelAllowlist(["claude-sonnet-4-6"]), "claude")).toBe(false);
  });
});
