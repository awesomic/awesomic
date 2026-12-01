/**
 * Project canvas layout wrapper — reads and patches `project_canvas_items`
 * (migration 056). The orchestrator-layer routes for these mutations land
 * in a focused backend slice; the `getCanvasItems` GET is read-only and
 * safe to ship alongside the UI composer.
 */

import { request } from "./client";
import { CanvasItemListSchema, CanvasItemSingleSchema } from "./schemas";

export type CanvasItemKind = "file" | "folder" | "task_artifact";

export interface CanvasItem {
  id: string;
  projectId: string;
  itemKind: CanvasItemKind;
  itemId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  rotation: number;
  locked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CanvasItemPatch {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  z?: number;
  rotation?: number;
  locked?: boolean;
}

export async function listCanvasItems(projectId: string): Promise<CanvasItem[]> {
  const { items } = await request<{ items: CanvasItem[] }>(`/projects/${projectId}/canvas/items`, {
    schema: CanvasItemListSchema,
  });
  return items;
}

export async function pinCanvasItem(
  projectId: string,
  input: {
    itemKind: CanvasItemKind;
    itemId: string;
    x: number;
    y: number;
    w?: number;
    h?: number;
  },
): Promise<CanvasItem> {
  const { item } = await request<{ item: CanvasItem }>(`/projects/${projectId}/canvas/items`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: CanvasItemSingleSchema,
  });
  return item;
}

export async function patchCanvasItem(itemId: string, patch: CanvasItemPatch): Promise<CanvasItem> {
  const { item } = await request<{ item: CanvasItem }>(`/canvas/items/${itemId}`, {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
    schema: CanvasItemSingleSchema,
  });
  return item;
}

export async function unpinCanvasItem(itemId: string): Promise<void> {
  await request<void>(`/canvas/items/${itemId}`, { method: "DELETE" });
}
