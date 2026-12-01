import { describe, expect, test } from "bun:test";
import { loadAccessibleTaskFollowerIds, loadTaskFollowingById, loadUsersWithTaskAccess } from "../task-followers.ts";

describe("task follower authority", () => {
  test("loads only explicit rows and never infers following from task visibility", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [{ task_id: "task-a", following: false }] };
      },
    };
    const result = await loadTaskFollowingById(pool as never, ["task-a", "task-b"], "user-a");
    expect(result).toEqual(new Map([["task-a", false]]));
    expect(calls[0]?.params).toEqual(["user-a", ["task-a", "task-b"]]);
  });

  test("filters enabled rows through current task access so revoked users cannot receive", async () => {
    const pool = {
      query: async (sql: string) =>
        // Each follower's team group rule: in no group.
        sql.includes("AS viewer_scope")
          ? { rows: [{ role: "member", viewer_scope: "team" }] }
          : {
              rows: [
                { user_id: "same-team", user_role: "user", team_id: "team-a", team_role: "member" },
                { user_id: "revoked", user_role: "user", team_id: "team-b", team_role: "member" },
              ],
            },
    };
    const result = await loadAccessibleTaskFollowerIds(pool as never, "task-a", {
      id: "task-a",
      createdBy: "creator",
      teamId: "team-a",
      projectId: null,
    });
    expect(result).toEqual(["same-team"]);
  });

  test("keeps only tagged users who can view the task, and reads nothing for no ids", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("AS viewer_scope")) return { rows: [{ role: "member", viewer_scope: "team" }] };
        return {
          rows: [
            { user_id: "same-team", user_role: "user", team_id: "team-a", team_role: "member" },
            { user_id: "other-team", user_role: "user", team_id: "team-b", team_role: "member" },
          ],
        };
      },
    };
    const task = { id: null, createdBy: "creator", teamId: "team-a", projectId: null };
    expect(await loadUsersWithTaskAccess(pool as never, task, [])).toEqual([]);
    expect(calls).toHaveLength(0);
    const result = await loadUsersWithTaskAccess(pool as never, task, ["same-team", "other-team", "same-team"]);
    expect(result).toEqual(["same-team"]);
    expect(calls[0]?.params).toEqual([["same-team", "other-team"]]);
  });
});
