import { describe, expect, test } from "bun:test";
import { computeAccountDeletionInventory, inventoryFingerprint } from "./inventory.ts";

describe("account deletion inventory", () => {
  test("classifies only verified, active continuing access paths", async () => {
    const queries: string[] = [];
    const db = {
      query: async (sql: string) => {
        queries.push(sql);
        if (queries.length === 1) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000001",
                name: "Solo",
                team_id: "t",
                visibility: "private",
                direct_survivor: false,
                privileged_team_survivor: false,
                ordinary_team_survivor: false,
              },
              {
                id: "00000000-0000-4000-8000-000000000002",
                name: "Shared direct",
                team_id: "t",
                visibility: "private",
                direct_survivor: true,
                privileged_team_survivor: false,
                ordinary_team_survivor: false,
              },
              {
                id: "00000000-0000-4000-8000-000000000003",
                name: "Shared team",
                team_id: "t",
                visibility: "team",
                direct_survivor: false,
                privileged_team_survivor: false,
                ordinary_team_survivor: true,
              },
            ],
          };
        }
        if (queries.length === 2) return { rows: [] };
        return {
          rows: [
            {
              private_chat_count: "2",
              file_count: "4",
              artifact_count: "1",
              video_count: "2",
              video_asset_count: "3",
              video_comment_count: "4",
              video_job_count: "5",
              published_copy_count: "1",
              comment_count: "3",
              showcase_count: "1",
            },
          ],
        };
      },
    };
    const inventory = await computeAccountDeletionInventory(db as never, "00000000-0000-4000-8000-000000000000");
    expect(inventory.deleted_forever.projects.map((project) => project.name)).toEqual(["Solo"]);
    expect(inventory.stays_with_your_team.projects.map((project) => project.name)).toEqual([
      "Shared direct",
      "Shared team",
    ]);
    expect(queries[0]).toContain("u.email_verified = TRUE");
    expect(queries[0]).toContain("u.disabled = FALSE");
    expect(queries[0]).toContain("pc.user_id <> $1");
    expect(queries[2]).toContain("FROM video_projects video");
    expect(queries[2]).toContain("m.team_id = video.team_id");
    expect(inventory.deleted_forever).toMatchObject({
      video_count: 2,
      video_asset_count: 3,
      video_comment_count: 4,
      video_job_count: 5,
    });
    expect(queries[2]).toContain("FROM video_assets asset");
    expect(queries[2]).toContain("FROM video_comments comment");
    expect(queries[2]).toContain("FROM video_generation_jobs job");
    expect(queries[2]).toContain("bound_video.created_by = $1");
    expect(queries[2]?.match(/FROM video_comments comment/g) ?? []).toHaveLength(1);
    expect(queries[0]).not.toContain("u.role IN");
    expect(queries[0]).not.toContain("created_by = $1 OR");
  });

  test("fingerprint covers names and classification inputs deterministically", async () => {
    const base = {
      user_id: "u",
      deleted_project_ids: ["p"],
      retained_project_ids: [],
      deleted_forever: {
        projects: [{ id: "p", name: "Solo" }],
        private_chat_count: 0,
        file_count: 0,
        artifact_count: 0,
        video_count: 0,
        video_asset_count: 0,
        video_comment_count: 0,
        video_job_count: 0,
        published_copy_count: 0,
        comment_count: 0,
        showcase_count: 0,
      },
      stays_with_your_team: { projects: [] },
      classification_inputs: [
        { id: "p", name: "Solo", team_id: "t", visibility: "private" as const, survivor_paths: [] },
      ],
      ownership_conflicts: [],
    };
    expect(await inventoryFingerprint(base)).toBe(await inventoryFingerprint({ ...base }));
    expect(await inventoryFingerprint(base)).not.toBe(
      await inventoryFingerprint({
        ...base,
        classification_inputs: [{ ...base.classification_inputs[0]!, name: "Renamed" }],
      }),
    );
  });
});
