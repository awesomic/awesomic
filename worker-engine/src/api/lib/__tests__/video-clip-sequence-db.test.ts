/**
 * DB-backed coverage for the scene-keyed clip_sequence membership fix.
 *
 * The pure placement helper (`placeSceneClipInSequence`) is unit-tested in
 * `src/api/__tests__/video-clip-sequence.test.ts`. This file proves the two
 * DB-writing seams that consume it end to end against real Postgres, so a
 * regression to the pre-fix "blind append" / "heal clobbers a deliberate
 * removal" behaviour fails loudly:
 *
 *   1. `appendAssetToWiredClipSequences` (worker completion path) is
 *      scene-keyed — re-running a scene REPLACES that scene's take in the
 *      wired sequence instead of appending a second entry, and marks it
 *      `clipsCurated`.
 *   2. `healClipSequences` never re-populates a `clipsCurated` (deliberately
 *      emptied) sequence, but DOES heal a non-curated empty one from its wired
 *      clips and marks the reconstruction curated.
 *
 * DB-only — kept separate from the pure-helper file so that stays DB-free.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
// The worker's completion-path append is private to its module; imported here to
// exercise the real DB write rather than a re-implementation.
import { appendAssetToWiredClipSequences } from "../../../queue/video-generation-worker.ts";
import { healClipSequences } from "../video-clip-sequence.ts";

const DB_AVAILABLE = await isDbReachable();
const describeWithDb = DB_AVAILABLE ? describe : describe.skip;

const createdTeamIds: string[] = [];
const createdUserIds: string[] = [];
const createdProjectIds: string[] = [];

async function seedTeam(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'vcs', $2)`, [teamId, `vcs-${teamId}`]);
  createdTeamIds.push(teamId);
  return teamId;
}

async function seedUser(pool: PgPool, teamId: string): Promise<string> {
  const userId = randomUUID();
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'vcs', $3)`, [
    userId,
    `vcs-${userId}@test.local`,
    teamId,
  ]);
  createdUserIds.push(userId);
  return userId;
}

async function seedVideoProject(pool: PgPool, teamId: string, userId: string): Promise<string> {
  const projectId = randomUUID();
  await pool.query(`INSERT INTO video_projects (id, team_id, title, created_by) VALUES ($1, $2, 'vcs video', $3)`, [
    projectId,
    teamId,
    userId,
  ]);
  createdProjectIds.push(projectId);
  return projectId;
}

/** Seeds one team + user + video project sharing that team. */
async function seedScope(pool: PgPool): Promise<{ projectId: string }> {
  const teamId = await seedTeam(pool);
  const userId = await seedUser(pool, teamId);
  const projectId = await seedVideoProject(pool, teamId, userId);
  return { projectId };
}

async function seedNode(pool: PgPool, projectId: string, nodeType: string, positionX = 0): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
     VALUES ($1, $2, $3, jsonb_build_object('x', $4::integer, 'y', 0), '{}'::jsonb)`,
    [id, projectId, nodeType, positionX],
  );
  return id;
}

async function seedClipSequenceNode(pool: PgPool, projectId: string, config: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
     VALUES ($1, $2, 'clip_sequence', '{"x":300,"y":0}'::jsonb, $3::jsonb)`,
    [id, projectId, JSON.stringify(config)],
  );
  return id;
}

async function seedClipEdge(pool: PgPool, projectId: string, videoNodeId: string, seqNodeId: string): Promise<void> {
  await pool.query(
    `INSERT INTO video_graph_edges (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
     VALUES ($1, $2, 'out', $3, 'clip')`,
    [projectId, videoNodeId, seqNodeId],
  );
}

async function seedGeneratedClip(pool: PgPool, projectId: string, nodeId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
     VALUES ($1, $2, $3, 'generated_clip', $4, 'video/mp4', 2048)`,
    [id, projectId, nodeId, `teams/test/video/${projectId}/${id}.mp4`],
  );
  return id;
}

/** Reads a node's JSONB config back from the DB (pg parses jsonb to an object). */
async function getNodeConfig(pool: PgPool, nodeId: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<{ config: unknown }>(`SELECT config FROM video_graph_nodes WHERE id = $1`, [
    nodeId,
  ]);
  const raw = rows[0]?.config;
  // JSONB guard (§4 #12): drivers usually parse to an object, but tolerate a string.
  if (typeof raw === "string") return JSON.parse(raw) as Record<string, unknown>;
  return (raw ?? {}) as Record<string, unknown>;
}

describeWithDb("clip_sequence membership — DB write paths", () => {
  let pool: PgPool;

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    const p = pool ?? (await getTestPool());
    // video_projects cascades to graph nodes/edges/assets (ON DELETE CASCADE).
    if (createdProjectIds.length) await p.query(`DELETE FROM video_projects WHERE id = ANY($1)`, [createdProjectIds]);
    if (createdUserIds.length) await p.query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds]);
    if (createdTeamIds.length) await p.query(`DELETE FROM teams WHERE id = ANY($1)`, [createdTeamIds]);
  });

  test("appendAssetToWiredClipSequences is scene-keyed — a re-run take REPLACES the prior, no duplicate", async () => {
    pool = await getTestPool();
    const { projectId } = await seedScope(pool);
    const videoNodeId = await seedNode(pool, projectId, "video_generation");

    // First take A, already wired into the sequence's membership.
    const assetA = await seedGeneratedClip(pool, projectId, videoNodeId);
    const seqNodeId = await seedClipSequenceNode(pool, projectId, { clipAssetIds: [assetA] });
    await seedClipEdge(pool, projectId, videoNodeId, seqNodeId);

    // Re-run mints take B for the SAME producing node (the scene).
    const assetB = await seedGeneratedClip(pool, projectId, videoNodeId);

    const client = await pool.connect();
    try {
      await appendAssetToWiredClipSequences(client, projectId, videoNodeId, assetB);
    } finally {
      client.release();
    }

    const config = await getNodeConfig(pool, seqNodeId);
    // B replaced A in place. Pre-fix blind append would have produced [A, B]
    // (the scene played twice in the export) — this assertion catches that.
    expect(config.clipAssetIds).toEqual([assetB]);
    // The worker marks the sequence curated so a later stale autosave can't revert it.
    expect(config.clipsCurated).toBe(true);
  });

  test("appendAssetToWiredClipSequences leaves an unwired sequence untouched", async () => {
    pool = await getTestPool();
    const { projectId } = await seedScope(pool);
    const videoNodeId = await seedNode(pool, projectId, "video_generation");
    // A clip_sequence with NO clip edge from the producing node — must not be written.
    const seqNodeId = await seedClipSequenceNode(pool, projectId, { clipAssetIds: [] });
    const assetB = await seedGeneratedClip(pool, projectId, videoNodeId);

    const client = await pool.connect();
    try {
      await appendAssetToWiredClipSequences(client, projectId, videoNodeId, assetB);
    } finally {
      client.release();
    }

    const config = await getNodeConfig(pool, seqNodeId);
    expect(config.clipAssetIds).toEqual([]);
    // Untouched: no curation marker was written because the sequence is not wired.
    expect(config.clipsCurated).toBeUndefined();
  });

  test("reverse completion still inserts clips in graph/shot order", async () => {
    pool = await getTestPool();
    const { projectId } = await seedScope(pool);
    const firstNodeId = await seedNode(pool, projectId, "video_generation", 0);
    const secondNodeId = await seedNode(pool, projectId, "video_generation", 1_000);
    const seqNodeId = await seedClipSequenceNode(pool, projectId, {});
    await seedClipEdge(pool, projectId, firstNodeId, seqNodeId);
    await seedClipEdge(pool, projectId, secondNodeId, seqNodeId);

    const secondAssetId = await seedGeneratedClip(pool, projectId, secondNodeId);
    const firstAssetId = await seedGeneratedClip(pool, projectId, firstNodeId);
    const client = await pool.connect();
    try {
      await appendAssetToWiredClipSequences(client, projectId, secondNodeId, secondAssetId);
      await appendAssetToWiredClipSequences(client, projectId, firstNodeId, firstAssetId);
    } finally {
      client.release();
    }

    const config = await getNodeConfig(pool, seqNodeId);
    expect(config.clipAssetIds).toEqual([firstAssetId, secondAssetId]);
  });

  test("healClipSequences never re-populates a deliberately-emptied (clipsCurated) sequence", async () => {
    pool = await getTestPool();
    const { projectId } = await seedScope(pool);
    const videoNodeId = await seedNode(pool, projectId, "video_generation");
    // A completed clip exists and IS wired, but the user emptied the sequence on purpose.
    const clipId = await seedGeneratedClip(pool, projectId, videoNodeId);
    const seqNodeId = await seedClipSequenceNode(pool, projectId, { clipAssetIds: [], clipsCurated: true });
    await seedClipEdge(pool, projectId, videoNodeId, seqNodeId);

    await healClipSequences(pool, projectId);

    const config = await getNodeConfig(pool, seqNodeId);
    // Heal must skip a curated sequence — re-adding clipId would resurrect a
    // scene the user deliberately removed.
    expect(config.clipAssetIds).toEqual([]);
    const revision = await pool.query<{ graph_revision: string }>(
      `SELECT graph_revision::text FROM video_projects WHERE id = $1`,
      [projectId],
    );
    expect(revision.rows[0]?.graph_revision).toBe("0");
    // Sanity: the clip that heal declined to add really is wired and real.
    expect(clipId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("healClipSequences heals a NON-curated empty sequence from its wired clip and marks it curated", async () => {
    pool = await getTestPool();
    const { projectId } = await seedScope(pool);
    const videoNodeId = await seedNode(pool, projectId, "video_generation");
    const clipId = await seedGeneratedClip(pool, projectId, videoNodeId);
    // Empty config with NO clipsCurated marker — a stale autosave clobbered the list.
    const seqNodeId = await seedClipSequenceNode(pool, projectId, {});
    await seedClipEdge(pool, projectId, videoNodeId, seqNodeId);

    await healClipSequences(pool, projectId);

    const config = await getNodeConfig(pool, seqNodeId);
    // Reconstructed from the wired video node's completed clip.
    expect(config.clipAssetIds).toEqual([clipId]);
    // Healing is authoritative — it sets clipsCurated so a subsequent stale
    // autosave can't clobber it right back and re-trigger a heal loop.
    expect(config.clipsCurated).toBe(true);
    const revision = await pool.query<{ graph_revision: string }>(
      `SELECT graph_revision::text FROM video_projects WHERE id = $1`,
      [projectId],
    );
    expect(revision.rows[0]?.graph_revision).toBe("1");
  });
});
