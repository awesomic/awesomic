/**
 * Route tests for /consistency-assets — covers happy path + an error per
 * route (§16 sibling pattern). Pool is stubbed; route handlers are
 * exercised directly with a synthesised AuthContext.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createConsistencyAssetsRoutes } from "../consistency-assets.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ASSET = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";

function ctx(role: AuthContext["teamRole"] = "owner"): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM,
    teamName: "T",
    teamRole: role,
  };
}

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  const txn = async (sql: string, params: unknown[] = []) => {
    for (const h of handlers) {
      if (h.match(sql)) {
        const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
        return { rows };
      }
    }
    return { rows: [] };
  };
  return {
    query: txn,
    connect: async () => ({
      query: txn,
      release: () => undefined,
    }),
  } as unknown as PgPool;
}

const NOW = new Date("2026-04-30T00:00:00Z");
const ASSET_ROW_FIXTURE = {
  id: ASSET,
  team_id: TEAM,
  name: "Acme Brand",
  slug: "acme",
  status: "draft",
  is_default: false,
  current_version_id: null,
  source_run_id: null,
  created_by: USER,
  metadata: {},
  deleted_at: null,
  created_at: NOW,
  updated_at: NOW,
};

describe("createConsistencyAssetsRoutes", () => {
  test("listAssets returns assets scoped to team_id", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("ORDER BY updated_at"),
        rows: [ASSET_ROW_FIXTURE],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.listAssets(new Request("http://localhost/consistency-assets"), ctx());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { assets: Array<{ id: string; team_id: string }> };
    expect(body.assets[0]?.id).toBe(ASSET);
    expect(body.assets[0]?.team_id).toBe(TEAM);
  });

  test("listAssets rejects an invalid status filter", async () => {
    const pool = makePool([]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.listAssets(new Request("http://localhost/consistency-assets?status=bogus"), ctx());
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_status");
  });

  test("createAsset inserts and returns 201", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("INSERT INTO consistency_assets"),
        rows: [{ ...ASSET_ROW_FIXTURE, name: "New", slug: "new" }],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.createAsset(
      new Request("http://localhost/consistency-assets", {
        method: "POST",
        body: JSON.stringify({ name: "New", slug: "new" }),
      }),
      ctx(),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { asset: { slug: string } };
    expect(body.asset.slug).toBe("new");
  });

  test("createAsset surfaces 409 on slug collision", async () => {
    const pool = makePool([
      { match: (s) => s.includes("INSERT INTO consistency_assets"), rows: [] },
      {
        match: (s) => s.includes("SELECT id FROM consistency_assets") && s.includes("slug = $2"),
        rows: [{ id: ASSET }],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.createAsset(
      new Request("http://localhost/consistency-assets", {
        method: "POST",
        body: JSON.stringify({ name: "Dup", slug: "acme" }),
      }),
      ctx(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; existing_id: string };
    expect(body.error).toBe("slug_taken");
    expect(body.existing_id).toBe(ASSET);
  });

  test("createAsset rejects malformed slug with 400", async () => {
    const pool = makePool([]);
    const routes = createConsistencyAssetsRoutes(pool);
    let threw = false;
    try {
      await routes.createAsset(
        new Request("http://localhost/consistency-assets", {
          method: "POST",
          body: JSON.stringify({ name: "X", slug: "Bad Slug!" }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as Error).message).toMatch(/slug/i);
    }
    expect(threw).toBe(true);
  });

  test("getAsset returns asset + versions", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [ASSET_ROW_FIXTURE],
      },
      {
        match: (s) => s.includes("FROM consistency_asset_versions") && s.includes("ORDER BY version_number"),
        rows: [
          {
            id: VERSION,
            asset_id: ASSET,
            version_number: 1,
            design_md_file_id: null,
            manifest_file_id: null,
            bundle_folder_id: null,
            manifest: '{"k":"v"}',
            checksum_sha256: null,
            created_by: USER,
            created_at: NOW,
          },
        ],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.getAsset(new Request(`http://localhost/consistency-assets/${ASSET}`), ctx());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      asset: { id: string };
      versions: Array<{ version_number: number; manifest: Record<string, unknown> }>;
    };
    expect(body.asset.id).toBe(ASSET);
    expect(body.versions[0]?.version_number).toBe(1);
    // §4 #12 JSONB guard — string is parsed.
    expect(body.versions[0]?.manifest).toEqual({ k: "v" });
  });

  test("getAsset returns 404 for unknown id", async () => {
    const pool = makePool([{ match: (s) => s.includes("FROM consistency_assets"), rows: [] }]);
    const routes = createConsistencyAssetsRoutes(pool);
    let threw = false;
    try {
      await routes.getAsset(new Request(`http://localhost/consistency-assets/${ASSET}`), ctx());
    } catch (err) {
      threw = true;
      expect((err as { statusCode: number }).statusCode).toBe(404);
    }
    expect(threw).toBe(true);
  });

  test("publishAsset rejects when no current_version_id", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [ASSET_ROW_FIXTURE],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.publishAsset(
      new Request(`http://localhost/consistency-assets/${ASSET}/publish`, { method: "POST" }),
      ctx(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("no_current_version");
  });

  test("publishAsset requires admin/owner role", async () => {
    const pool = makePool([]);
    const routes = createConsistencyAssetsRoutes(pool);
    let threw = false;
    try {
      await routes.publishAsset(
        new Request(`http://localhost/consistency-assets/${ASSET}/publish`, { method: "POST" }),
        ctx("member"),
      );
    } catch (err) {
      threw = true;
      expect((err as { statusCode: number }).statusCode).toBe(403);
    }
    expect(threw).toBe(true);
  });

  test("setDefaultAsset requires status=published", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [{ ...ASSET_ROW_FIXTURE, status: "draft" }],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.setDefaultAsset(
      new Request(`http://localhost/consistency-assets/${ASSET}/set-default`, { method: "POST" }),
      ctx(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("must_be_published");
  });

  test("createVersion inserts row and bumps current_version_id", async () => {
    let updateCalled = false;
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [ASSET_ROW_FIXTURE],
      },
      {
        match: (s) => s.includes("SELECT id FROM consistency_assets") && s.includes("FOR UPDATE"),
        rows: [{ id: ASSET }],
      },
      { match: (s) => s.includes("MAX(version_number)"), rows: [{ v: 2 }] },
      {
        match: (s) => s.includes("INSERT INTO consistency_asset_versions"),
        rows: [
          {
            id: VERSION,
            asset_id: ASSET,
            version_number: 2,
            design_md_file_id: null,
            manifest_file_id: null,
            bundle_folder_id: null,
            manifest: { spec: 1 },
            checksum_sha256: null,
            created_by: USER,
            created_at: NOW,
          },
        ],
      },
      {
        match: (s) => {
          if (s.includes("UPDATE consistency_assets SET current_version_id")) {
            updateCalled = true;
            return true;
          }
          return false;
        },
        rows: [],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.createVersion(
      new Request(`http://localhost/consistency-assets/${ASSET}/versions`, {
        method: "POST",
        body: JSON.stringify({ manifest: { spec: 1 } }),
      }),
      ctx(),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { version: { version_number: number } };
    expect(body.version.version_number).toBe(2);
    expect(updateCalled).toBe(true);
  });

  test("createVersion rejects non-hex checksum", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [ASSET_ROW_FIXTURE],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    let threw = false;
    try {
      await routes.createVersion(
        new Request(`http://localhost/consistency-assets/${ASSET}/versions`, {
          method: "POST",
          body: JSON.stringify({ checksum_sha256: "not-hex" }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as Error).message).toMatch(/checksum/);
    }
    expect(threw).toBe(true);
  });

  test("getUsage aggregates per asset_version_id and purpose", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM consistency_assets") && s.includes("WHERE id = $1"),
        rows: [ASSET_ROW_FIXTURE],
      },
      {
        match: (s) => s.includes("FROM run_consistency_assets rca"),
        rows: [
          { asset_version_id: VERSION, version_number: 1, purpose: "prompt_context", run_count: "5" },
          { asset_version_id: VERSION, version_number: 1, purpose: "reference", run_count: 2 },
        ],
      },
    ]);
    const routes = createConsistencyAssetsRoutes(pool);
    const res = await routes.getUsage(new Request(`http://localhost/consistency-assets/${ASSET}/usage`), ctx());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      usage: Array<{
        asset_version_id: string;
        version_number: number;
        purpose: string;
        run_count: number;
      }>;
      purposes: string[];
    };
    expect(body.usage).toEqual([
      { asset_version_id: VERSION, version_number: 1, purpose: "prompt_context", run_count: 5 },
      { asset_version_id: VERSION, version_number: 1, purpose: "reference", run_count: 2 },
    ]);
    expect(body.purposes).toContain("prompt_context");
  });
});
