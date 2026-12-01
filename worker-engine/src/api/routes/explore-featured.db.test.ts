import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import { resolveExploreFeaturedItems } from "./explore-featured.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("Explore Featured cards (real Postgres)", () => {
  test("shows a public author on a featured skill and hides a private one on a prompt, by id or slug", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const author = async (name: string, profilePublic: boolean) =>
        String(
          (
            await client.query<{ id: string }>(
              `INSERT INTO users (email, password_hash, name, profile_public)
             VALUES ('explore-author-' || gen_random_uuid() || '@test.local', 'x', $1, $2)
             RETURNING id::text`,
              [name, profilePublic],
            )
          ).rows[0]?.id,
        );
      const skill = async (kind: string, createdBy: string) => {
        const id = randomUUID();
        await client.query(
          `INSERT INTO skills (id, slug, name, description, category, source_kind, visibility, status, created_by, kind)
           VALUES ($1, $2, $2, 'Featured', 'Brand Kit', 'manual', 'public', 'active', $3, $4)`,
          [id, `featured-${id}`, createdBy, kind],
        );
        return { id, slug: `featured-${id}` };
      };
      const publicAuthor = await author("Pat", true);
      const shared = await skill("skill", publicAuthor);
      const hidden = await skill("prompt", await author("Sam", false));

      const resolved = await resolveExploreFeaturedItems(client, [
        { item_type: "skill", item_ref: shared.id },
        { item_type: "skill", item_ref: hidden.slug },
      ]);
      const cards = [...resolved.values()].map(({ card }) => [card.ref, card.type, card.author, card.author_private]);
      expect(cards).toEqual([
        [
          shared.id,
          "skill",
          { id: publicAuthor, display_name: "Pat", avatar_url: null, profile_url: `/u/${publicAuthor}` },
          false,
        ],
        [hidden.slug, "prompt", null, true],
      ]);
    });
  });
});
