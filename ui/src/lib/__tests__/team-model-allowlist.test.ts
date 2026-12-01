import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_OPTIONS } from "../agent-models";
import {
  allowedCatalogModelIds,
  allowedMemberModelIds,
  allowlistAfterToggle,
  effectiveTeamModelAllowlist,
  isModelAllowedByTeam,
  isProviderAllowedByTeam,
  memberAllowlistAfterToggle,
  memberModelsLabel,
  parseMemberModelAllowlist,
  parseTeamModelAllowlist,
  retiredAllowedModelIds,
} from "../team-model-allowlist";

const FIRST = AGENT_MODEL_OPTIONS[0].id;
const SECOND = AGENT_MODEL_OPTIONS[1].id;

describe("parseTeamModelAllowlist", () => {
  it("reads every not-an-array value as no restriction, never as an empty allowlist", () => {
    // A storage or deploy accident must not be able to stop a team working,
    // which is the same trade the server-side parser makes.
    for (const raw of [undefined, null, "claude-opus-5", 7, {}, { models: [FIRST] }]) {
      expect(parseTeamModelAllowlist(raw)).toBeNull();
    }
  });

  it("reads an empty or all-blank list as no restriction", () => {
    expect(parseTeamModelAllowlist([])).toBeNull();
    expect(parseTeamModelAllowlist(["", "   "])).toBeNull();
  });

  it("trims, drops non-strings, and de-duplicates a real list", () => {
    expect(parseTeamModelAllowlist([` ${FIRST} `, FIRST, 3, null, SECOND])).toEqual([FIRST, SECOND]);
  });

  it("reads an entry naming a retired model as also allowing its successor, as the server does", () => {
    // Without this an allowlist of only `claude-opus-5` matches nothing in the
    // catalog, the picker fails open to every model, and the server refuses all of them.
    const allowlist = effectiveTeamModelAllowlist(["claude-opus-5"]);
    expect(allowlist).toEqual(["claude-opus-5", "claude-opus-5-5"]);
    expect(allowedCatalogModelIds(allowlist)).toEqual(["claude-opus-5-5"]);
    expect(isModelAllowedByTeam(allowlist, "claude-opus-5-5")).toBe(true);
    expect(isModelAllowedByTeam(parseTeamModelAllowlist(["claude-opus-5-5"]), "claude-opus-5")).toBe(false);
  });

  it("admits each new text model for a team that allowed only its retired predecessor", () => {
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["gpt-5.5"]), "gpt-6.1-sol")).toBe(true);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["gpt-5.6-sol"]), "gpt-6.1-sol")).toBe(true);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["gpt-5.6-luna"]), "gpt-6-luna")).toBe(true);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["gpt-5.5"]), "gpt-6-luna")).toBe(false);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["claude-sonnet-5"]), "claude-sonnet-5-5")).toBe(true);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["claude-haiku-4-5"]), "claude-haiku-5-5")).toBe(true);
    expect(isModelAllowedByTeam(effectiveTeamModelAllowlist(["z-ai/glm-5.2"]), "z-ai/glm-5.3")).toBe(true);
  });

  it("lets the owner switch a migrated successor off, and stores the successor on any save", () => {
    const allowlist = parseTeamModelAllowlist(["gpt-6.1-sol", "claude-opus-5"]);
    expect(retiredAllowedModelIds(allowlist)).toEqual([]);

    const opusOff = allowlistAfterToggle(allowlist, "claude-opus-5-5", false);
    expect(opusOff).toEqual(["gpt-6.1-sol"]);
    // Read back the way the next page load does: Opus 5.5 must stay off.
    expect(isModelAllowedByTeam(parseTeamModelAllowlist(opusOff), "claude-opus-5-5")).toBe(false);

    const sonnetOn = allowlistAfterToggle(allowlist, "claude-sonnet-5", true);
    expect(sonnetOn).toContain("claude-opus-5-5");
    expect(sonnetOn).not.toContain("claude-opus-5");
  });
});

describe("parseMemberModelAllowlist", () => {
  it("reads an empty list as nothing allowed: the server already narrowed it to this member", () => {
    // `teamAllowedAgentModels` is the team list narrowed by the member's own,
    // so empty means the two no longer overlap and the server refuses every turn.
    const allowlist = parseMemberModelAllowlist([]);
    expect(allowlist).toEqual([]);
    expect(isProviderAllowedByTeam(allowlist, "claude")).toBe(false);
    expect(isProviderAllowedByTeam(allowlist, "codex")).toBe(false);
  });

  it("reads everything else exactly as the team allowlist does", () => {
    for (const raw of [undefined, null, "claude-opus-5", {}, ["", "   "], [` ${FIRST} `, FIRST, SECOND]]) {
      expect(parseMemberModelAllowlist(raw)).toEqual(parseTeamModelAllowlist(raw));
    }
  });
});

describe("isModelAllowedByTeam", () => {
  it("permits every model when there is no allowlist", () => {
    for (const option of AGENT_MODEL_OPTIONS) {
      expect(isModelAllowedByTeam(null, option.id)).toBe(true);
    }
  });

  it("permits exactly what the list names, and matches exactly", () => {
    expect(isModelAllowedByTeam([FIRST], FIRST)).toBe(true);
    expect(isModelAllowedByTeam([FIRST], SECOND)).toBe(false);
    // Never guess that a near-match was intended.
    expect(isModelAllowedByTeam([FIRST], `${FIRST}-high`)).toBe(false);
    expect(isModelAllowedByTeam([FIRST], FIRST.toUpperCase())).toBe(false);
  });
});

describe("effectiveTeamModelAllowlist", () => {
  it("keeps an allowlist that names at least one catalog model", () => {
    expect(effectiveTeamModelAllowlist([FIRST])).toEqual([FIRST]);
    // An unknown id alongside a known one is kept: the known one still filters.
    expect(effectiveTeamModelAllowlist([FIRST, "retired/model"])).toEqual([FIRST, "retired/model"]);
  });

  it("ignores an allowlist that would leave the picker empty", () => {
    // Every id retired from the catalog. Honouring this would render a picker
    // with nothing in it, which a person cannot act on — and the server still
    // refuses the turn either way, so failing open costs nothing.
    expect(effectiveTeamModelAllowlist(["retired/one", "retired/two"])).toBeNull();
  });

  it("treats a missing value as not-loaded rather than nothing-allowed", () => {
    expect(effectiveTeamModelAllowlist(undefined)).toBeNull();
  });
});

describe("allowlistAfterToggle", () => {
  const ALL = AGENT_MODEL_OPTIONS.map((option) => option.id);

  it("turns an unrestricted team into everything-but-the-one just switched off", () => {
    expect(allowlistAfterToggle(null, FIRST, false)).toEqual(ALL.filter((id) => id !== FIRST));
  });

  it("returns to the permissive default once the whole catalog is allowed again", () => {
    // Not a frozen list of every current model: that would silently have to be
    // maintained as the catalog grows.
    const missingOne = ALL.filter((id) => id !== FIRST);
    expect(allowlistAfterToggle(missingOne, FIRST, true)).toBeNull();
  });

  it("keeps catalog order however the owner clicks", () => {
    const reversed = [SECOND, FIRST];
    expect(allowlistAfterToggle(reversed, AGENT_MODEL_OPTIONS[2].id, true)).toEqual([
      FIRST,
      SECOND,
      AGENT_MODEL_OPTIONS[2].id,
    ]);
  });

  it("never drops an allowed id the catalog has since retired", () => {
    // The data-loss case: toggling one model must not quietly delete the rest
    // of an owner's saved configuration.
    const withRetired = [FIRST, SECOND, "retired/model"];
    expect(allowlistAfterToggle(withRetired, SECOND, false)).toEqual([FIRST, "retired/model"]);
    expect(allowlistAfterToggle(withRetired, AGENT_MODEL_OPTIONS[2].id, true)).toContain("retired/model");
  });

  it("stays a list rather than clearing while a retired id is still held", () => {
    const everythingPlusRetired = [...ALL, "retired/model"];
    expect(allowlistAfterToggle(everythingPlusRetired, FIRST, true)).toEqual(everythingPlusRetired);
  });

  it("splits catalog and retired ids for the panel's own counters", () => {
    expect(allowedCatalogModelIds(null)).toEqual(ALL);
    expect(allowedCatalogModelIds([FIRST, "retired/model"])).toEqual([FIRST]);
    expect(retiredAllowedModelIds([FIRST, "retired/model"])).toEqual(["retired/model"]);
    expect(retiredAllowedModelIds(null)).toEqual([]);
  });
});

describe("isProviderAllowedByTeam", () => {
  const CLAUDE_IDS = AGENT_MODEL_OPTIONS.filter((o) => o.provider === "claude").map((o) => o.id);
  const CODEX_IDS = AGENT_MODEL_OPTIONS.filter((o) => o.provider === "codex").map((o) => o.id);

  it("permits every provider when the team restricted nothing", () => {
    expect(isProviderAllowedByTeam(null, "claude")).toBe(true);
  });

  it("permits a provider the allowlist names at least one model of", () => {
    expect(isProviderAllowedByTeam([CLAUDE_IDS[0]], "claude")).toBe(true);
  });

  it("refuses a provider the allowlist names no model of", () => {
    expect(isProviderAllowedByTeam(CODEX_IDS, "claude")).toBe(false);
  });

  it("ignores ids this catalog does not know", () => {
    // A retired id must not make a provider look available: the picker would
    // offer nothing and the server would refuse the turn anyway.
    expect(isProviderAllowedByTeam(["claude-from-2019"], "claude")).toBe(false);
  });
});

describe("one member's model list", () => {
  it("offers a member only what the team allows, and all of it when they have no list of their own", () => {
    expect(allowedMemberModelIds(null, [FIRST, SECOND])).toEqual([FIRST, SECOND]);
    expect(allowedMemberModelIds([SECOND, "not-in-team"], [FIRST, SECOND])).toEqual([SECOND]);
    expect(allowedMemberModelIds(null, null)).toHaveLength(AGENT_MODEL_OPTIONS.length);
  });

  it("switching one model off stores the rest of the team's models for that member", () => {
    expect(memberAllowlistAfterToggle(null, [FIRST, SECOND, AGENT_MODEL_OPTIONS[2].id], SECOND, false)).toEqual([
      FIRST,
      AGENT_MODEL_OPTIONS[2].id,
    ]);
  });

  it("switching everything the team allows back on clears the member's list rather than freezing it", () => {
    // A frozen full list would quietly withhold every model the team adds later.
    expect(memberAllowlistAfterToggle([FIRST], [FIRST, SECOND], SECOND, true)).toBeNull();
  });

  it("never drops a member's id the catalog has since retired, exactly as the team list keeps one", () => {
    // The data-loss case again, one level down: toggling one of this person's
    // models must not quietly delete the rest of what the owner saved for them.
    const team = [FIRST, SECOND, AGENT_MODEL_OPTIONS[2].id];
    const withRetired = [FIRST, SECOND, "retired/model"];
    expect(memberAllowlistAfterToggle(withRetired, team, SECOND, false)).toEqual([FIRST, "retired/model"]);
    expect(memberAllowlistAfterToggle(withRetired, team, AGENT_MODEL_OPTIONS[2].id, true)).toContain("retired/model");
  });

  it("keeps a member's list, rather than clearing it, while a retired id is still held", () => {
    expect(memberAllowlistAfterToggle([FIRST, "retired/model"], [FIRST, SECOND], SECOND, true)).toEqual([
      FIRST,
      SECOND,
      "retired/model",
    ]);
  });

  it("keeps a member's model the team has switched off for now, so it returns when the team allows it again", () => {
    const third = AGENT_MODEL_OPTIONS[2].id;
    const fourth = AGENT_MODEL_OPTIONS[3].id;
    // The owner gave this person [FIRST, fourth]; the team then switched fourth off.
    expect(memberAllowlistAfterToggle([FIRST, fourth], [FIRST, SECOND, third], third, true)).toEqual([
      FIRST,
      third,
      fourth,
    ]);
    expect(memberAllowlistAfterToggle([FIRST, fourth], [FIRST, SECOND, third], SECOND, true)).not.toBeNull();
    // With every model the team offers back on, the list clears rather than freezing:
    // `null` follows the team, so the switched-off model returns with it anyway.
    expect(memberAllowlistAfterToggle([FIRST, third, fourth], [FIRST, SECOND, third], SECOND, true)).toBeNull();
  });

  it("never stores a model the team does not allow", () => {
    expect(memberAllowlistAfterToggle(null, [FIRST, SECOND], "not-in-team", true)).toBeNull();
    expect(
      memberAllowlistAfterToggle([FIRST], [FIRST, SECOND, AGENT_MODEL_OPTIONS[2].id], "not-in-team", true),
    ).toEqual([FIRST]);
  });
});

describe("the member row's Models label", () => {
  it("says All models when the person has no list of their own", () => {
    expect(memberModelsLabel(null, [FIRST, SECOND])).toBe("All models");
  });

  it("counts against the models the team allows, not the whole catalog", () => {
    expect(memberModelsLabel([SECOND], [FIRST, SECOND, AGENT_MODEL_OPTIONS[2].id])).toBe("1 of 3");
    expect(memberModelsLabel([FIRST], null)).toBe(`1 of ${AGENT_MODEL_OPTIONS.length}`);
  });

  it("still says the person is limited before the team list has loaded", () => {
    expect(memberModelsLabel([FIRST], undefined)).toBe("Limited");
  });
});
