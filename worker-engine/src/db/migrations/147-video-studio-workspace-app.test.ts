import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/147-video-studio-workspace-app.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/147-video-studio-workspace-app.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

describe("147-video-studio-workspace-app migration SQL", () => {
  test("adds workspace_local and seeds the Video Studio catalog app", () => {
    expect(MIGRATION_SQL).toContain("'workspace_local'");
    expect(MIGRATION_SQL).toContain("'video-studio'");
    expect(MIGRATION_SQL).toContain("'Video Studio'");
    expect(MIGRATION_SQL).toContain("seed:video-studio:workspace-local-v1");
    expect(MIGRATION_SQL).toContain('"workspace_local": true');
    expect(MIGRATION_SQL).toContain('"render_video"');
    expect(MIGRATION_SQL).not.toContain("rm_sec_");
  });

  test("ships a guarded rollback companion", () => {
    expect(MIGRATION_DOWN_SQL).toContain("seed:video-studio:workspace-local-v1");
    expect(MIGRATION_DOWN_SQL).toContain("NOT EXISTS (SELECT 1 FROM mcp_installations");
    expect(MIGRATION_DOWN_SQL).toContain("transport_kind = 'workspace_local'");
  });
});

describeMigration("migration 147 - Video Studio workspace app", () => {
  test("adds a validated workspace-local app with no endpoint or secrets", async () => {
    const pool = await getTestPool();

    const { rows } = await pool.query<{
      slug: string;
      display_name: string;
      source_kind: string;
      transport_kind: string;
      endpoint_url: string | null;
      secret_schema: Record<string, unknown>;
      tool_manifest: Array<{ name: string; capability_class: string; default_policy: string }>;
      registry_metadata: Record<string, unknown>;
      risk_level: string;
      validation_status: string;
    }>(
      `SELECT
         ms.slug,
         ms.display_name,
         ms.source_kind,
         msv.transport_kind,
         msv.endpoint_url,
         msv.secret_schema,
         msv.tool_manifest,
         msv.registry_metadata,
         msv.risk_level,
         msv.validation_status
       FROM mcp_servers ms
       JOIN mcp_server_versions msv ON msv.id = ms.latest_version_id
      WHERE ms.slug = 'video-studio'`,
    );

    expect(rows[0]).toMatchObject({
      slug: "video-studio",
      display_name: "Video Studio",
      source_kind: "verified_proxy",
      transport_kind: "workspace_local",
      endpoint_url: null,
      secret_schema: {},
      risk_level: "low",
      validation_status: "passed",
    });
    expect(rows[0]?.registry_metadata).toMatchObject({
      workspace_local: true,
      engine: "remotion",
    });
    expect(rows[0]?.tool_manifest).toEqual([
      expect.objectContaining({
        name: "render_video",
        capability_class: "write",
        default_policy: "always_allow",
      }),
    ]);
  });

  test("down migration preserves the seed when a team has installed it", async () => {
    const pool = await getTestPool();

    await withTx(pool, async (client) => {
      const { rows } = await client.query<{
        team_id: string;
        server_id: string;
        version_id: string;
      }>(
        `SELECT t.id::text AS team_id, ms.id::text AS server_id, msv.id::text AS version_id
           FROM teams t
           JOIN mcp_servers ms ON ms.slug = 'video-studio'
           JOIN mcp_server_versions msv ON msv.id = ms.latest_version_id
          LIMIT 1`,
      );
      const seed = rows[0];
      expect(seed).toBeDefined();
      if (!seed) return;

      await client.query(
        `INSERT INTO mcp_installations (team_id, server_id, version_id, status, settings)
         VALUES ($1, $2, $3, 'configured', '{}'::jsonb)
         ON CONFLICT (team_id, server_id) DO UPDATE
           SET version_id = EXCLUDED.version_id,
               status = EXCLUDED.status`,
        [seed.team_id, seed.server_id, seed.version_id],
      );

      await client.query(MIGRATION_DOWN_SQL);

      const after = await client.query<{ latest_version_id: string | null; version_exists: boolean }>(
        `SELECT ms.latest_version_id::text,
                EXISTS (
                  SELECT 1
                    FROM mcp_server_versions msv
                   WHERE msv.id = $1
                ) AS version_exists
           FROM mcp_servers ms
          WHERE ms.id = $2`,
        [seed.version_id, seed.server_id],
      );

      expect(after.rows[0]).toEqual({
        latest_version_id: seed.version_id,
        version_exists: true,
      });
    });
  });
});
