import { describe, expect, test } from "bun:test";
import {
  enqueueSkillCoverOptimization,
  enqueueSkillCoverRetirement,
  parseSkillCoverUrl,
  skillCoverPreview,
  skillCoverStorageKey,
  skillCoverUploadPaths,
} from "../skill-cover.ts";

const SKILL = "11111111-1111-4111-8111-111111111111";
const MEDIA = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

function recordingClient() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    client: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    } as never,
  };
}

describe("skill cover URL grammar", () => {
  test("accepts an allowlisted still or clip under the skill's own cover path", () => {
    expect(parseSkillCoverUrl(`/skills/${SKILL}/cover/${MEDIA}.webp`)).toEqual({
      skillId: SKILL,
      mediaId: MEDIA,
      ext: "webp",
      mime: "image/webp",
      kind: "image",
    });
    expect(parseSkillCoverUrl(`/skills/${SKILL}/cover/${MEDIA}.mov`)?.kind).toBe("video");
  });

  test("normalizes letter case so one file is one storage key", () => {
    const parsed = parseSkillCoverUrl(`/skills/${SKILL.toUpperCase()}/cover/${MEDIA.toUpperCase()}.MP4`);
    expect(parsed).toMatchObject({ skillId: SKILL, mediaId: MEDIA, ext: "mp4", mime: "video/mp4" });
    expect(parsed && skillCoverStorageKey(parsed)).toBe(`gallery/skills/${SKILL}/${MEDIA}.mp4`);
  });

  test.each([
    `/skills/${SKILL}/cover/${MEDIA}.svg`,
    `/skills/${SKILL}/cover/${MEDIA}.html`,
    `/skills/${SKILL}/cover/${MEDIA}.constructor`,
    `/skills/${SKILL}/cover/../${MEDIA}.png`,
    `/skills/${SKILL}/cover/${MEDIA}.png/..`,
    `/skills/brand-guidelines/cover/${MEDIA}.png`,
    `/trends/${SKILL}/uploads/${MEDIA}.png`,
    `https://cdn.example.com/skills/${SKILL}/cover/${MEDIA}.png`,
    `/skills/${SKILL}/cover/${MEDIA}.png?x=1`,
    "",
  ])("rejects %p", (url) => {
    expect(parseSkillCoverUrl(url)).toBeNull();
  });

  test("names new uploads in the same grammar it parses", () => {
    const paths = skillCoverUploadPaths(SKILL);
    expect(paths.storageKey(MEDIA, "png")).toBe(`gallery/skills/${SKILL}/${MEDIA}.png`);
    expect(parseSkillCoverUrl(paths.assetPath(MEDIA, "png"))).toMatchObject({ skillId: SKILL, mediaId: MEDIA });
  });
});

describe("skill cover Explore preview", () => {
  test("maps a still, a clip with its poster, and no cover", () => {
    const still = `/skills/${SKILL}/cover/${MEDIA}.webp`;
    const clip = `/skills/${SKILL}/cover/${MEDIA}.mp4`;
    expect(skillCoverPreview(still, null)).toEqual({ kind: "image", url: still, poster: null });
    expect(skillCoverPreview(clip, still)).toEqual({ kind: "video", url: clip, poster: still });
    expect(skillCoverPreview(null, null)).toEqual({ kind: "none", url: null, poster: null });
    expect(skillCoverPreview("https://cdn.example.com/x.png", null)).toEqual({ kind: "none", url: null, poster: null });
  });
});

describe("skill cover queue and retirement", () => {
  test("retires only this skill's own cover file, under the cleanup path lock", async () => {
    const { calls, client } = recordingClient();
    await enqueueSkillCoverRetirement(client, SKILL, `/skills/${SKILL}/cover/${MEDIA}.png`);
    await enqueueSkillCoverRetirement(client, SKILL, `/skills/${OTHER}/cover/${MEDIA}.png`);
    await enqueueSkillCoverRetirement(client, SKILL, null);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toContain("pg_advisory_xact_lock");
    expect(calls[1]?.params[0]).toEqual([`gallery/skills/${SKILL}/${MEDIA}.png`]);
  });

  test("queues a video cover once per source", async () => {
    const { calls, client } = recordingClient();
    const clip = `/skills/${SKILL}/cover/${MEDIA}.mov`;
    await enqueueSkillCoverOptimization(client, SKILL, clip);
    expect(calls[0]?.sql).toContain("ON CONFLICT (skill_id, source_url) WHERE skill_id IS NOT NULL DO NOTHING");
    expect(calls[0]?.params).toEqual([SKILL, clip]);
  });
});
