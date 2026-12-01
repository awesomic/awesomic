import * as v from "valibot";
import { request } from "./client";

export const ExploreCardTypeSchema = v.picklist(["made", "agent", "skill", "prompt", "app"]);
export const ExplorePreviewKindSchema = v.picklist(["image", "video", "logo", "none"]);

export const ExploreCardSchema = v.strictObject({
  type: ExploreCardTypeSchema,
  ref: v.string(),
  title: v.string(),
  subtitle: v.nullable(v.string()),
  preview: v.strictObject({
    kind: ExplorePreviewKindSchema,
    url: v.nullable(v.string()),
    poster: v.nullable(v.string()),
  }),
  author: v.nullable(
    v.strictObject({
      id: v.string(),
      displayName: v.string(),
      avatarUrl: v.nullable(v.string()),
      profileUrl: v.nullable(v.string()),
    }),
  ),
  authorPrivate: v.boolean(),
  models: v.array(v.string()),
  href: v.string(),
  /** Only on fallback trend cards: the trend's category slug. */
  category: v.optional(v.nullable(v.string())),
  /** Only on fallback trend cards: the category's taxonomy label ("AI agents"), shown as the caption. */
  categoryLabel: v.optional(v.nullable(v.string())),
});

/** `fallback` marks public trends standing in for an empty curated list ("Trending on Awesomic"). */
export const ExploreFeaturedSchema = v.strictObject({
  items: v.array(ExploreCardSchema),
  fallback: v.optional(v.boolean()),
});

export type ExploreCard = v.InferOutput<typeof ExploreCardSchema>;
export type ExploreFeatured = v.InferOutput<typeof ExploreFeaturedSchema>;

export async function fetchExploreFeatured(): Promise<ExploreFeatured> {
  return request<ExploreFeatured>("/explore/featured", {
    retry: false,
    schema: ExploreFeaturedSchema,
  });
}
