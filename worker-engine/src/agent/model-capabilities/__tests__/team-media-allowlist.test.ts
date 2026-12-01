/**
 * The team media allowlist policy.
 *
 * The tests that matter most are the precedence ones: team is a ceiling, a
 * project may only narrow it, and when both forbid a model the person is told
 * about the team. Everything else here pins the permissive-default direction,
 * which is the same direction the text allowlist chose and for the same reason
 * — a cleared or unreadable policy must never read as "generate nothing".
 */

import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import {
  assertMediaModelAllowedForTeam,
  isMediaModelAllowedForTeam,
  loadTeamMediaPolicy,
  parseTeamMediaAllowlist,
  parseTeamMediaPolicy,
  projectMediaRefusalMessage,
  resolveMediaModelDenial,
  teamMediaRefusalMessage,
  UNRESTRICTED_TEAM_MEDIA_POLICY,
} from "../team-media-allowlist.ts";

describe("parseTeamMediaAllowlist", () => {
  test("an absent policy is null, which permits everything", () => {
    expect(parseTeamMediaAllowlist(null)).toBeNull();
    expect(parseTeamMediaAllowlist(undefined)).toBeNull();
  });

  test("an EMPTY array reads as no restriction, never as 'nothing allowed'", () => {
    // The whole safety direction of this module in one assertion. Reading []
    // as "this team may generate nothing" would turn a cleared field into an
    // outage for everyone on the team.
    expect(parseTeamMediaAllowlist([])).toBeNull();
  });

  test("a malformed value reads as no restriction rather than as an empty list", () => {
    expect(parseTeamMediaAllowlist("google/veo-3.1-lite")).toBeNull();
    expect(parseTeamMediaAllowlist(42)).toBeNull();
    expect(parseTeamMediaAllowlist({ image: [] })).toBeNull();
  });

  test("non-string and blank entries are dropped, the rest survive", () => {
    expect(parseTeamMediaAllowlist(["google/veo-3.1-lite", 7, "", "   ", null])).toEqual(["google/veo-3.1-lite"]);
  });

  test("entries are trimmed and de-duplicated", () => {
    expect(parseTeamMediaAllowlist([" alibaba/wan-2.7 ", "alibaba/wan-2.7"])).toEqual(["alibaba/wan-2.7"]);
  });
});

describe("parseTeamMediaPolicy", () => {
  test("reads the two columns independently", () => {
    const policy = parseTeamMediaPolicy({
      allowed_image_models: ["openai/gpt-5-image-mini"],
      allowed_video_models: null,
    });

    expect(policy.image).toEqual(["openai/gpt-5-image-mini"]);
    expect(policy.video).toBeNull();
  });

  test("a row with neither column set is the unrestricted policy", () => {
    expect(parseTeamMediaPolicy({})).toEqual(UNRESTRICTED_TEAM_MEDIA_POLICY);
  });
});

describe("isMediaModelAllowedForTeam", () => {
  test("a null allowlist permits every model, including an unnamed one", () => {
    expect(isMediaModelAllowedForTeam(null, "google/veo-3.1-lite")).toBe(true);
    expect(isMediaModelAllowedForTeam(null, undefined)).toBe(true);
  });

  test("a configured allowlist refuses an unnamed model", () => {
    // A generation that names no model runs the provider default, so an
    // undefined model must not slip past a configured allowlist: that would
    // make the control bypassable by leaving the field out.
    expect(isMediaModelAllowedForTeam(["google/veo-3.1-lite"], undefined)).toBe(false);
  });

  test("comparison is exact — a near match is not a match", () => {
    expect(isMediaModelAllowedForTeam(["google/veo-3.1-lite"], "google/veo-3.1-fast")).toBe(false);
    expect(isMediaModelAllowedForTeam(["google/veo-3.1-lite"], "google/veo-3.1-lite")).toBe(true);
  });
});

describe("resolveMediaModelDenial", () => {
  test("permits a model both policies allow", () => {
    expect(
      resolveMediaModelDenial({
        allowlist: ["google/veo-3.1-lite", "alibaba/wan-2.7"],
        model: "alibaba/wan-2.7",
        projectExclusions: ["kwaivgi/kling-v3.0-pro"],
      }),
    ).toBeNull();
  });

  test("a project may NARROW the team ceiling", () => {
    expect(
      resolveMediaModelDenial({
        allowlist: ["google/veo-3.1-lite", "alibaba/wan-2.7"],
        model: "alibaba/wan-2.7",
        projectExclusions: ["alibaba/wan-2.7"],
      }),
    ).toBe("project");
  });

  test("a project can NEVER widen the team ceiling", () => {
    // The invariant that makes this a spend control rather than a suggestion:
    // no project setting, and nobody editing one, can reach a model the owner
    // did not permit.
    expect(
      resolveMediaModelDenial({
        allowlist: ["google/veo-3.1-lite"],
        model: "kwaivgi/kling-v3.0-pro",
        projectExclusions: [],
      }),
    ).toBe("team");
  });

  test("when BOTH forbid it, the team is reported — the stronger, less local cause", () => {
    // Reporting "excluded in this project" here would send the person to edit
    // a project setting that cannot unblock them.
    expect(
      resolveMediaModelDenial({
        allowlist: ["google/veo-3.1-lite"],
        model: "kwaivgi/kling-v3.0-pro",
        projectExclusions: ["kwaivgi/kling-v3.0-pro"],
      }),
    ).toBe("team");
  });

  test("an unrestricted team still respects project exclusions", () => {
    expect(
      resolveMediaModelDenial({
        allowlist: null,
        model: "kwaivgi/kling-v3.0-pro",
        projectExclusions: ["kwaivgi/kling-v3.0-pro"],
      }),
    ).toBe("project");
  });

  test("absent project exclusions are treated as none, not as a block", () => {
    expect(resolveMediaModelDenial({ allowlist: null, model: "google/veo-3.1-lite" })).toBeNull();
  });
});

describe("refusal messages", () => {
  test("the team refusal names the permitted models, because only `message` reaches the browser", () => {
    const message = teamMediaRefusalMessage("video", ["google/veo-3.1-lite", "alibaba/wan-2.7"]);

    expect(message).toContain("google/veo-3.1-lite");
    expect(message).toContain("alibaba/wan-2.7");
    expect(message).toContain("video model");
  });

  test("a long permitted list is summarised rather than dumped", () => {
    const many = Array.from({ length: 9 }, (_, index) => `provider/model-${index}`);

    expect(teamMediaRefusalMessage("image", many)).toContain("and 3 more");
  });

  test("the project refusal points at the project policy instead", () => {
    expect(projectMediaRefusalMessage("video", "alibaba/wan-2.7")).toContain("project model policy");
  });
});

describe("assertMediaModelAllowedForTeam", () => {
  test("permits a model on the allowlist", () => {
    expect(() =>
      assertMediaModelAllowedForTeam("image", ["openai/gpt-5-image-mini"], "openai/gpt-5-image-mini"),
    ).not.toThrow();
  });

  test("refuses with a ValidationError, so it lands at admission before any spend", () => {
    expect(() => assertMediaModelAllowedForTeam("image", ["openai/gpt-5-image-mini"], "openai/gpt-5-image")).toThrow(
      ValidationError,
    );
  });
});

describe("loadTeamMediaPolicy", () => {
  test("reads both columns for the team", async () => {
    const pool = {
      query: async () => ({
        rows: [{ allowed_image_models: ["openai/gpt-5-image-mini"], allowed_video_models: null }],
      }),
    };

    const policy = await loadTeamMediaPolicy(pool as never, "11111111-1111-4111-8111-111111111111");

    expect(policy.image).toEqual(["openai/gpt-5-image-mini"]);
    expect(policy.video).toBeNull();
  });

  test("a team row that cannot be read is NOT treated as 'allow everything'", async () => {
    // A transient database problem must not become a bypass of the spend
    // control. Reporting the absence lets the caller choose 503 vs refusal.
    const pool = { query: async () => ({ rows: [] }) };

    await expect(loadTeamMediaPolicy(pool as never, "11111111-1111-4111-8111-111111111111")).rejects.toThrow(
      ValidationError,
    );
  });
});
