/**
 * Pure derivation of a clip_sequence's ordered `clipAssetIds` from the generated
 * clips of the video nodes wired into its `clip` handle.
 *
 * Used to HEAL a sequence whose stored `clipAssetIds` was lost — e.g. a stale
 * full-graph autosave (`PUT /graph`) overwrote the node config, clobbering the
 * worker's authoritative append. The caller-provided graph order is the source
 * of truth; provider completion timing never changes playback order.
 */

import type { PgPool } from "@/db/pool.ts";
import { withVideoGraphRevisionMutation } from "@/video-studio/graph-revision.ts";

/** Stable shot order: canvas position first, creation/id only as deterministic tie-breakers. */
export function videoNodeOrderBySql(alias?: string): string {
  if (alias !== undefined && !/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error("Invalid SQL alias");
  const prefix = alias ? `${alias}.` : "";
  return [
    `CASE WHEN jsonb_typeof(${prefix}position->'x') = 'number' THEN (${prefix}position->>'x')::numeric ELSE 0 END ASC`,
    `CASE WHEN jsonb_typeof(${prefix}position->'y') = 'number' THEN (${prefix}position->>'y')::numeric ELSE 0 END ASC`,
    `${prefix}created_at ASC`,
    `${prefix}id ASC`,
  ].join(", ");
}

export interface ClipSequenceEdge {
  sourceNodeId: string;
  targetNodeId: string;
  targetHandle: string;
}

export interface GeneratedClipAsset {
  id: string;
  nodeId: string | null;
  createdAt: string;
}

export function reconstructClipAssetIds(args: {
  clipSequenceNodeId: string;
  edges: readonly ClipSequenceEdge[];
  videoNodeIds: ReadonlySet<string>;
  videoNodeOrder?: readonly string[];
  generatedClips: readonly GeneratedClipAsset[];
}): string[] {
  const { clipSequenceNodeId, edges, videoNodeIds, videoNodeOrder, generatedClips } = args;
  const wiredVideoNodeIds = new Set(
    edges
      .filter(
        (e) => e.targetNodeId === clipSequenceNodeId && e.targetHandle === "clip" && videoNodeIds.has(e.sourceNodeId),
      )
      .map((e) => e.sourceNodeId),
  );
  if (wiredVideoNodeIds.size === 0) return [];

  const byNode = new Map<string, GeneratedClipAsset[]>();
  for (const clip of generatedClips) {
    if (clip.nodeId === null || !wiredVideoNodeIds.has(clip.nodeId)) continue;
    const list = byNode.get(clip.nodeId) ?? [];
    list.push(clip);
    byNode.set(clip.nodeId, list);
  }

  const rank = new Map((videoNodeOrder ?? []).map((nodeId, index) => [nodeId, index]));
  return [...byNode.entries()]
    .map(([nodeId, clips]) => {
      const sorted = clips.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return {
        nodeId,
        first: sorted[0] as GeneratedClipAsset,
        latest: sorted[sorted.length - 1] as GeneratedClipAsset,
      };
    })
    .sort((a, b) => {
      const aRank = rank.get(a.nodeId);
      const bRank = rank.get(b.nodeId);
      if (aRank !== undefined || bRank !== undefined) {
        if (aRank === undefined) return 1;
        if (bRank === undefined) return -1;
        return aRank - bRank;
      }
      return a.first.createdAt.localeCompare(b.first.createdAt) || a.nodeId.localeCompare(b.nodeId);
    })
    .map((scene) => scene.latest.id);
}

/**
 * Scene-keyed replace-or-insert for a clip_sequence's `clipAssetIds`.
 *
 * Membership is one entry per producing video node (a "scene") holding that
 * scene's currently-selected take. Blind append was the root of the desync
 * family: re-running a scene appended a SECOND entry for the same node, so the
 * final MP4 played the scene twice. `sceneAssetIds` is every generated_clip id
 * the producing node has minted; the new take replaces whichever of them is
 * already in the list (dropping any further same-scene duplicates), else it is
 * appended. Idempotent: re-applying an id already present is a no-op.
 */
export function placeSceneClipInSequence(args: {
  clipAssetIds: readonly string[];
  sceneAssetIds: ReadonlySet<string>;
  newAssetId: string;
  sceneNodeId?: string;
  videoNodeOrder?: readonly string[];
  assetNodeIdByAssetId?: ReadonlyMap<string, string>;
}): string[] {
  const { clipAssetIds, sceneAssetIds, newAssetId, sceneNodeId, videoNodeOrder, assetNodeIdByAssetId } = args;
  // No same-scene entry yet → insert by graph order when asset ownership is
  // available, otherwise retain the append fallback. We intentionally do NOT
  // early-return
  // when `newAssetId` is already present — the collapse loop below still runs, so
  // a list a UI writer already duplicated (e.g. [B1, B2] for one scene) gets
  // repaired to [B2] the next time the server touches it, instead of being frozen.
  if (!clipAssetIds.some((id) => sceneAssetIds.has(id))) {
    if (clipAssetIds.includes(newAssetId)) return [...clipAssetIds];
    if (sceneNodeId && videoNodeOrder && assetNodeIdByAssetId) {
      const rank = new Map(videoNodeOrder.map((nodeId, index) => [nodeId, index]));
      const sceneRank = rank.get(sceneNodeId);
      if (sceneRank !== undefined) {
        const insertionIndex = clipAssetIds.findIndex((id) => {
          const existingNodeId = assetNodeIdByAssetId.get(id);
          const existingRank = existingNodeId === undefined ? undefined : rank.get(existingNodeId);
          return existingRank !== undefined && existingRank > sceneRank;
        });
        if (insertionIndex >= 0) {
          return [...clipAssetIds.slice(0, insertionIndex), newAssetId, ...clipAssetIds.slice(insertionIndex)];
        }
      }
    }
    return [...clipAssetIds, newAssetId];
  }
  const next: string[] = [];
  let placed = false;
  for (const id of clipAssetIds) {
    if (sceneAssetIds.has(id)) {
      if (!placed) {
        next.push(newAssetId);
        placed = true;
      }
      // Drop any further stale take of the same scene.
      continue;
    }
    next.push(id);
  }
  return next;
}

function parseConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function stringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter((id): id is string => typeof id === "string");
}

export function clipAssetIdsFromConfig(raw: unknown): string[] {
  const config = parseConfig(raw);
  const canonical = stringArray(config.clipAssetIds);
  if (canonical && canonical.length > 0) return canonical;
  return stringArray(config.clip_asset_ids) ?? canonical ?? [];
}

export function normalizeClipSequenceConfig(raw: unknown): Record<string, unknown> {
  const config = { ...parseConfig(raw) };
  const ids = clipAssetIdsFromConfig(config);
  delete config.clip_asset_ids;
  if ("clipAssetIds" in config || ids.length > 0) config.clipAssetIds = ids;
  return config;
}

/**
 * Repair clip_sequence nodes whose stored `clipAssetIds` was lost (clobbered).
 * For each clip_sequence with an empty/missing list, reconstruct from the wired
 * video nodes' completed clips and persist. No-op for healthy sequences, so it
 * is safe to call on every full-load and before export. Does NOT override a
 * non-empty list — that is the user's curated order (reorder/remove) — and NEVER
 * touches a `clipsCurated` sequence, so a deliberately-emptied one stays empty.
 */
export async function healClipSequences(
  pool: PgPool,
  videoProjectId: string,
): Promise<{ changed: boolean; currentRevision: number }> {
  const result = await withVideoGraphRevisionMutation(pool, videoProjectId, async (client) => {
    const seqRes = await client.query<{ id: string; config: unknown }>(
      `SELECT id, config FROM video_graph_nodes WHERE video_project_id = $1 AND node_type = 'clip_sequence'`,
      [videoProjectId],
    );
    const emptySequences = seqRes.rows.filter((r) => {
      const config = parseConfig(r.config);
      if (config.clipsCurated === true) return false; // user authoritatively set membership (incl. empty)
      return clipAssetIdsFromConfig(config).length === 0;
    });
    if (emptySequences.length === 0) return { value: undefined, changed: false };

    const edgesRes = await client.query<{
      source_node_id: string;
      target_node_id: string;
      target_handle: string;
    }>(`SELECT source_node_id, target_node_id, target_handle FROM video_graph_edges WHERE video_project_id = $1`, [
      videoProjectId,
    ]);
    const videoRes = await client.query<{ id: string }>(
      `SELECT id FROM video_graph_nodes
        WHERE video_project_id = $1 AND node_type = 'video_generation'
        ORDER BY ${videoNodeOrderBySql()}`,
      [videoProjectId],
    );
    const clipsRes = await client.query<{ id: string; node_id: string | null; created_at: string | Date }>(
      `SELECT id, node_id, created_at FROM video_assets WHERE video_project_id = $1 AND kind = 'generated_clip'`,
      [videoProjectId],
    );

    const edges = edgesRes.rows.map((e) => ({
      sourceNodeId: e.source_node_id,
      targetNodeId: e.target_node_id,
      targetHandle: e.target_handle,
    }));
    const videoNodeIds = new Set(videoRes.rows.map((r) => r.id));
    const videoNodeOrder = videoRes.rows.map((r) => r.id);
    const generatedClips: GeneratedClipAsset[] = clipsRes.rows.map((c) => ({
      id: c.id,
      nodeId: c.node_id,
      createdAt: typeof c.created_at === "string" ? c.created_at : new Date(c.created_at).toISOString(),
    }));

    let changed = false;
    for (const seq of emptySequences) {
      const ids = reconstructClipAssetIds({
        clipSequenceNodeId: seq.id,
        edges,
        videoNodeIds,
        videoNodeOrder,
        generatedClips,
      });
      if (ids.length === 0) continue;
      await client.query(
        // Healing IS an authoritative reconstruction — mark curated so a subsequent
        // stale autosave can't clobber it right back and re-trigger a heal loop.
        `UPDATE video_graph_nodes
          SET config = jsonb_set(
                jsonb_set(COALESCE(config, '{}'::jsonb), '{clipAssetIds}', $2::jsonb),
                '{clipsCurated}', 'true'::jsonb
              ),
              updated_at = NOW()
        WHERE id = $1`,
        [seq.id, JSON.stringify(ids)],
      );
      changed = true;
    }
    return { value: undefined, changed, markExportStale: changed };
  });
  return { changed: result.changed, currentRevision: result.currentRevision };
}
