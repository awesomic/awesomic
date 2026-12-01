import { describe, expect, test } from "bun:test";
import { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION } from "@/agent/session.ts";
import { queuedFollowUpFields } from "../agent-message-follow-up.ts";

const base = { session: { provider_options: {} }, teamId: "team-1", userId: "user-1", promptSkills: [] };

describe("queuedFollowUpFields", () => {
  test("records the session's Stop count at accept time", () => {
    const session = { provider_options: { [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: 7 } };
    expect(queuedFollowUpFields({ ...base, session })).toEqual({
      queuedUserSkillBindings: [],
      acceptedAtStopGeneration: 7,
    });
  });

  test("reads a session that was never stopped, or holds a malformed count, as zero Stops", () => {
    expect(queuedFollowUpFields(base).acceptedAtStopGeneration).toBe(0);
    const malformed = { provider_options: { [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: "7" } };
    expect(queuedFollowUpFields({ ...base, session: malformed }).acceptedAtStopGeneration).toBe(0);
  });

  test("snapshots the exact skill versions for a team chat", () => {
    const fields = queuedFollowUpFields({ ...base, promptSkills: [{ id: "skill-1", latest_version_id: "v1" }] });
    expect(fields.queuedUserSkillBindings).toEqual([
      { skillId: "skill-1", versionId: "v1", teamId: "team-1", userId: "user-1" },
    ]);
  });

  test("refuses skills outside a team chat", () => {
    expect(() =>
      queuedFollowUpFields({ ...base, teamId: null, promptSkills: [{ id: "skill-1", latest_version_id: "v1" }] }),
    ).toThrow("skills can only be used in team chats");
  });
});
