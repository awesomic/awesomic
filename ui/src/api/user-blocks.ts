import * as v from "valibot";
import { request } from "./client";
import type { ContentReportTarget } from "./content-reports";

/** Mirrors worker-engine/src/api/routes/user-blocks.ts: a viewer blocks the creator of public work. */
export type BlockableTarget = ContentReportTarget & { type: "gallery_item" | "user_profile" };

/** Work that names exactly one creator; the server accepts these target types only. */
export function isBlockableTarget(target: ContentReportTarget): target is BlockableTarget {
  return target.type === "gallery_item" || target.type === "user_profile";
}

export interface BlockedCreator {
  userId: string;
  /** Null when the creator's profile is private. */
  name: string | null;
  createdAt: string;
}

const BlockStateSchema = v.object({ blocked: v.boolean() });
const BlockedCreatorSchema = v.object({
  userId: v.string(),
  name: v.nullable(v.string()),
  createdAt: v.string(),
});

/** Block the creator of this work. The server resolves who that is. */
export async function blockCreator(target: BlockableTarget): Promise<void> {
  await request(`/user-blocks`, {
    method: "POST",
    body: { targetType: target.type, targetId: target.id },
    retry: false,
    schema: BlockStateSchema,
  });
}

export async function fetchBlockedCreators(): Promise<BlockedCreator[]> {
  const res = await request<{ blocks: BlockedCreator[] }>(`/user-blocks`, {
    schema: v.object({ blocks: v.array(BlockedCreatorSchema) }),
  });
  return res.blocks;
}

export async function unblockCreator(userId: string): Promise<void> {
  await request(`/user-blocks/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    retry: false,
    schema: BlockStateSchema,
  });
}
