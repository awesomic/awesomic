import { describe, expect, it } from "bun:test";
import { stampActorOnPayload } from "../lib/actor-payload.ts";

const ctx = { userId: "user-123", userRole: "admin", teamRole: "owner" } as const;

describe("stampActorOnPayload", () => {
  it("merges actor fields onto an existing payload without dropping other keys", () => {
    const out = stampActorOnPayload({ brief: "hi", _project_id: "p1" }, ctx);
    expect(out).toEqual({
      brief: "hi",
      _project_id: "p1",
      _actor_user_id: "user-123",
      _actor_user_role: "admin",
      _actor_team_role: "owner",
    });
  });

  it("creates a fresh payload when undefined is passed", () => {
    const out = stampActorOnPayload(undefined, ctx);
    expect(out).toEqual({
      _actor_user_id: "user-123",
      _actor_user_role: "admin",
      _actor_team_role: "owner",
    });
  });

  it("stamp overrides any caller-supplied actor fields (current caller wins)", () => {
    const out = stampActorOnPayload({ _actor_user_id: "stale-original-creator", _actor_user_role: "viewer" }, ctx);
    expect(out._actor_user_id).toBe("user-123");
    expect(out._actor_user_role).toBe("admin");
  });

  it("preserves null teamRole when the caller is not on a team", () => {
    const out = stampActorOnPayload({}, { userId: "u", userRole: "user", teamRole: null });
    expect(out._actor_team_role).toBeNull();
  });
});
