import * as v from "valibot";
import { isUploadedCoverPath } from "../lib/trend-submission-media";
import { request } from "./client";
import { type GalleryItem, parseGalleryItemCoverFields } from "./gallery";

/** One UTC day of agent run time across the user's chats. */
export interface ActivityDay {
  date: string;
  seconds: number;
  /** The most of the user's agents running at the same moment that day. */
  peakAgents: number;
}

/** The model the user started the most turns with in the last seven days, and the agent it ran on most. */
export interface FavouriteThisWeek {
  model: string;
  provider: string | null;
  turns: number;
}

export interface UserProfile {
  id: string;
  name: string | null;
  avatarUrl: string | null;
  profilePublic: boolean;
  /** True when the authenticated viewer is the profile owner. */
  isOwner: boolean;
  joinedAt: string;
  /** Agent run time over the last year (the activity grid's window), in seconds. */
  totalAgentSeconds: number;
  /** The single longest agent run in the last year, in seconds. */
  longestRunSeconds: number;
  /** The UTC day ("YYYY-MM-DD") the longest run started, or null without one. */
  longestRunDate: string | null;
  /** Last ~year of agent time per day. */
  activity: ActivityDay[];
  /** Null when no turn in the last seven days recorded a model. */
  favouriteThisWeek: FavouriteThisWeek | null;
  /** Tokens the user's agents used over the grid's year; owner-only, null for visitors. */
  totalTokens: number | null;
  /** The output share of `totalTokens`, for the card's token speed; owner-only, null for visitors. */
  outputTokens: number | null;
}

// A worker deployed before peaks and favourites existed omits them; read that as none.
const ActivityDaySchema = v.object({ date: v.string(), seconds: v.number(), peakAgents: v.optional(v.number(), 0) });
const FavouriteThisWeekSchema = v.object({ model: v.string(), provider: v.nullable(v.string()), turns: v.number() });

const UserProfileSchema = v.object({
  profile: v.object({
    id: v.string(),
    name: v.nullable(v.string()),
    avatarUrl: v.nullable(v.string()),
    profilePublic: v.boolean(),
    isOwner: v.boolean(),
    joinedAt: v.string(),
    totalAgentSeconds: v.number(),
    longestRunSeconds: v.number(),
    // A worker deployed before the run's day omits it; read that as none.
    longestRunDate: v.optional(v.nullable(v.string()), null),
    activity: v.array(ActivityDaySchema),
    favouriteThisWeek: v.optional(v.nullable(FavouriteThisWeekSchema), null),
    // A worker deployed before the token total omits it; read that as unknown.
    totalTokens: v.optional(v.nullable(v.number()), null),
    // A worker deployed before the output total omits it; read that as unknown.
    outputTokens: v.optional(v.nullable(v.number()), null),
  }),
});

// Showcase items are GalleryItems (the profile Showcase tab reuses GalleryCard).
// `sortOrder` here is the per-user personal order, not the global trends order.
const ShowcaseItemSchema = v.pipe(
  v.object({
    id: v.string(),
    title: v.string(),
    category: v.string(),
    thumbnailUrl: v.nullable(v.string()),
    accessType: v.picklist(["free", "premium"]),
    sortOrder: v.number(),
    status: v.optional(v.string()),
    isPublished: v.optional(v.boolean()),
    prompt: v.nullish(v.string()),
    createdAt: v.string(),
    coverVideoUrl: v.nullish(v.string()),
    coverPosterUrl: v.nullish(v.string()),
    coverGeneration: v.nullish(v.number()),
    assetUrl: v.nullish(v.string()),
    assetKind: v.nullish(v.picklist(["image", "video"])),
    // Card fields; parseGalleryItemCoverFields owns their shape checks.
    tags: v.optional(v.array(v.string())),
    metadata: v.nullish(v.record(v.string(), v.unknown())),
    author: v.nullish(v.unknown()),
    authorPrivate: v.optional(v.boolean()),
    likedByMe: v.optional(v.boolean()),
    models: v.optional(v.array(v.string())),
    // Server-decided Remix eligibility; the public item never carries its source or run.
    remixable: v.optional(v.boolean()),
  }),
  // The server's three kinds of public media: a direct asset, a ready frozen cover, or the
  // author's uploaded still on the thumbnail. Missing one would blank the whole showcase.
  v.check(
    (item) =>
      Boolean(item.assetUrl && item.assetKind) ||
      Boolean(
        item.coverVideoUrl &&
          item.coverPosterUrl &&
          Number.isInteger(item.coverGeneration) &&
          (item.coverGeneration ?? 0) > 0,
      ) ||
      isUploadedCoverPath(item.thumbnailUrl),
    "Showcase item has no complete public media",
  ),
);

const ShowcaseSchema = v.object({
  items: v.array(ShowcaseItemSchema),
  isOwner: v.boolean(),
});

export async function getUserProfile(userId: string): Promise<{ profile: UserProfile }> {
  return request<{ profile: UserProfile }>(`/users/${encodeURIComponent(userId)}/profile`, {
    schema: UserProfileSchema,
  });
}

export async function getUserShowcase(userId: string): Promise<{ items: GalleryItem[]; isOwner: boolean }> {
  const response = await request<{ items: GalleryItem[]; isOwner: boolean }>(
    `/users/${encodeURIComponent(userId)}/showcase`,
    {
      schema: ShowcaseSchema,
    },
  );
  return { ...response, items: response.items.map(parseGalleryItemCoverFields) };
}

/** Owner-only: persist a new order for the user's showcase items. */
export async function reorderShowcase(userId: string, orderedIds: string[]): Promise<{ message: string }> {
  return request<{ message: string }>(`/users/${encodeURIComponent(userId)}/showcase/reorder`, {
    method: "PATCH",
    body: { items: orderedIds.map((id) => ({ id })) },
  });
}
