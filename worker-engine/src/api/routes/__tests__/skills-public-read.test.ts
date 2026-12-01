import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { getPublicSkill, listPublicSkills, type PublicSkillReadRow, toPublicSkillWire } from "../skills-public-read.ts";

const SKILL_ID = "11111111-1111-4111-8111-111111111111";
const AUTHOR_ID = "22222222-2222-4222-8222-222222222222";

function row(overrides: Partial<PublicSkillReadRow> = {}): PublicSkillReadRow {
  return {
    id: SKILL_ID,
    slug: "launch-qa",
    name: "Launch QA",
    description: "Review a launch.",
    long_description: null,
    kind: "skill",
    category: "Quality",
    tags: ["qa"],
    source_kind: "manual",
    visibility: "community",
    latest_version_id: "33333333-3333-4333-8333-333333333333",
    latest_version_label: "v1",
    validation_status: "passed",
    created_by: AUTHOR_ID,
    author_name: "Ada",
    author_avatar_url: "/avatar.png",
    author_profile_public: true,
    author_disabled: false,
    cover_url: null,
    cover_poster_url: null,
    ...overrides,
  };
}

describe("public skill reads", () => {
  test("maps the exact anonymous allowlist and gates private author profiles", () => {
    const visible = toPublicSkillWire(row());
    expect(Object.keys(visible).sort()).toEqual(
      [
        "author",
        "author_private",
        "category",
        "cover_poster_url",
        "cover_url",
        "description",
        "id",
        "kind",
        "long_description",
        "name",
        "slug",
        "source_kind",
        "tags",
        "verified",
        "version",
        "visibility",
      ].sort(),
    );
    expect(visible.author).toEqual({
      id: AUTHOR_ID,
      display_name: "Ada",
      avatar_url: "/avatar.png",
      profile_url: `/u/${AUTHOR_ID}`,
    });
    expect(toPublicSkillWire(row({ author_profile_public: false }))).toMatchObject({
      author: null,
      author_private: true,
    });
    expect(visible).not.toHaveProperty("owner_team_id");
    expect(visible).not.toHaveProperty("created_by");
    expect(visible).not.toHaveProperty("installed");
  });

  test("carries a public skill's cover and its poster still", () => {
    const cover = `/skills/${SKILL_ID}/cover/44444444-4444-4444-8444-444444444444.mp4`;
    const poster = `/skills/${SKILL_ID}/cover/55555555-5555-4555-8555-555555555555.webp`;
    expect(toPublicSkillWire(row({ cover_url: cover, cover_poster_url: poster }))).toMatchObject({
      cover_url: cover,
      cover_poster_url: poster,
    });
  });

  test("lists only active public/community rows and defaults kind to skill", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [row()] };
      },
    } as unknown as PgPool;
    await expect(listPublicSkills(pool, new URL("https://studio.test/skills"))).resolves.toHaveLength(1);
    expect(calls[0]?.sql).toContain("s.status = 'active'");
    expect(calls[0]?.sql).toContain("s.visibility IN ('public', 'community')");
    expect(calls[0]?.params).toEqual(["skill"]);
  });

  test("private and missing detail share the same not-found result", async () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
    await expect(getPublicSkill(pool, "private-skill")).rejects.toMatchObject({ statusCode: 404 });
    await expect(getPublicSkill(pool, "missing-skill")).rejects.toMatchObject({ statusCode: 404 });
  });
});
