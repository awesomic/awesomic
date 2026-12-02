import { describe, expect, test } from "bun:test";
import { buildUserPayload, USER_PAYLOAD_SQL_COLUMNS } from "../user-payload.ts";

const TEAM = { teamId: "team-1", teamName: "Acme", teamRole: "owner" };
const ROW = {
  id: "u-1",
  email: "a@b.com",
  name: "Ada",
  role: "user",
  avatar_url: "/api/users/u-1/avatar",
  profile_public: false,
  agent_model_toggles: { providers: {}, models: {} },
};

describe("buildUserPayload", () => {
  test("maps snake_case row to camelCase payload incl. profilePublic", () => {
    expect(buildUserPayload(ROW, TEAM)).toEqual({
      id: "u-1",
      email: "a@b.com",
      email_placeholder: false,
      name: "Ada",
      role: "user",
      avatarUrl: "/api/users/u-1/avatar",
      profilePublic: false,
      agentModelToggles: { providers: {}, models: {} },
      onboarding: {},
      job_title: null,
      teamId: "team-1",
      teamName: "Acme",
      teamRole: "owner",
    });
  });

  test("defaults profilePublic to true when the column is null/undefined", () => {
    expect(buildUserPayload({ ...ROW, profile_public: null }, TEAM).profilePublic).toBe(true);
    const { profile_public: _omit, ...withoutFlag } = ROW;
    expect(buildUserPayload(withoutFlag, TEAM).profilePublic).toBe(true);
  });

  test("includes featureFlags only when provided", () => {
    expect("featureFlags" in buildUserPayload(ROW, TEAM)).toBe(false);
    expect(buildUserPayload(ROW, TEAM, { beta: true }).featureFlags).toEqual({ beta: true });
  });

  test("carries the Video Studio switch only when a path read it", () => {
    expect("video_studio_enabled" in buildUserPayload(ROW, TEAM)).toBe(false);
    expect("video_studio_enabled" in buildUserPayload(ROW, TEAM, undefined, {})).toBe(false);
    expect(buildUserPayload(ROW, TEAM, undefined, { videoStudioEnabled: false }).video_studio_enabled).toBe(false);
    expect(buildUserPayload(ROW, TEAM, {}, { videoStudioEnabled: true }).video_studio_enabled).toBe(true);
  });

  test("pins every user mutation projection to persisted model toggles", () => {
    expect(USER_PAYLOAD_SQL_COLUMNS).toContain("agent_model_toggles");
  });

  test("carries the job title on every user projection (migration 374)", () => {
    expect(USER_PAYLOAD_SQL_COLUMNS).toContain("job_title");
    expect(buildUserPayload({ ...ROW, job_title: "Brand designer" }, TEAM).job_title).toBe("Brand designer");
  });

  test("carries the account onboarding flags on every user projection", () => {
    expect(USER_PAYLOAD_SQL_COLUMNS).toContain("onboarding");
    const onboarding = { welcome: { status: "done", at: "2026-09-24T10:00:00.000Z" }, stale: true };
    expect(buildUserPayload({ ...ROW, onboarding }, TEAM).onboarding).toEqual({
      welcome: { status: "done", at: "2026-09-24T10:00:00.000Z" },
    });
  });

  test("includes teamAllowedAgentModels only when the path actually read it", () => {
    // Absent is "this response did not carry it", which the UI must not read as
    // "this team may run nothing" — the avatar and PATCH paths omit it.
    expect("teamAllowedAgentModels" in buildUserPayload(ROW, TEAM)).toBe(false);
    expect(buildUserPayload(ROW, { ...TEAM, allowedAgentModels: null }).teamAllowedAgentModels).toBeNull();
    expect(buildUserPayload(ROW, { ...TEAM, allowedAgentModels: ["gpt-5.5"] }).teamAllowedAgentModels).toEqual([
      "gpt-5.5",
    ]);
  });

  test("carries the seat flag on the paths that read it", () => {
    // Same absent-vs-null contract as the allowlists above: a path that did
    // not read the seat omits the key, so the UI can tell "not loaded" from
    // "this account cannot send".
    expect("canSendTalentTasks" in buildUserPayload(ROW, TEAM)).toBe(false);
    expect(buildUserPayload(ROW, { ...TEAM, canSendTalentTasks: true }).canSendTalentTasks).toBe(true);
    expect(buildUserPayload(ROW, { ...TEAM, canSendTalentTasks: false }).canSendTalentTasks).toBe(false);
  });

  test("carries the per-member rollout flag on the paths that read it", () => {
    // Same absent-vs-null contract as the allowlists above: the avatar and
    // PATCH paths never selected the column, so the key is absent there and the
    // UI can tell "not loaded" from "this team is off". A team that stored
    // `false` must not look like "not loaded", or the UI would offer a Plan
    // column for a team the quota gate is not enforcing.
    expect("teamPlanPerMember" in buildUserPayload(ROW, TEAM)).toBe(false);
    expect(buildUserPayload(ROW, { ...TEAM, planPerMember: true }).teamPlanPerMember).toBe(true);
    expect(buildUserPayload(ROW, { ...TEAM, planPerMember: false }).teamPlanPerMember).toBe(false);
  });

  test("flags the setup link's placeholder email so the app can hide it and offer credentials", () => {
    const owner = { ...ROW, email: "owner@0b7c3a52-5d0e-4f0e-9c1a-0d6f8e2b4a11.invalid" };
    expect(buildUserPayload(owner, TEAM).email_placeholder).toBe(true);
    expect(buildUserPayload(ROW, TEAM).email_placeholder).toBe(false);
  });
});
