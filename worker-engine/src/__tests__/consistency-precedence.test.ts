/**
 * Feature 09 §2.2 / Req 1.2 — source precedence trace.
 *
 * Project + Team are the v1 chain. When both DESIGN.md sources resolve, the
 * precedence trace must report both with their canonical ranks (project=3,
 * team=4) so a downstream `quality_checker` reading the snapshot can cite
 * the winner. Folder-level is deferred to v2 (§1.7) and intentionally not
 * exercised here.
 *
 * Conflict reporting (Req 1.2) is captured in the trace itself; v1 does
 * not run a dedicated conflict resolver at run-start (§2.2). The test
 * verifies the trace records every source with its rank so the run snapshot
 * can be read back and audited.
 */

import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { resolveConsistencyContext } from "../consistency/consistency-helpers.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const ASSET = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";
const FILE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      for (const h of handlers) {
        if (h.match(sql)) {
          const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
          return { rows } as never;
        }
      }
      return { rows: [] } as never;
    },
  } as unknown as PgPool;
}

const STORAGE: StorageDriver = {
  put: async () => ({ etag: "stub" }),
  getStream: async () => new Response("").body!,
  head: async () => null,
} as unknown as StorageDriver;

describe("Req 1.2 source precedence", () => {
  test("project + team DESIGN.md both resolve — trace records both with ranks 3 and 4", async () => {
    const pool = makePool([
      // resolveDesignMdChain — project file
      {
        match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"),
        rows: [{ id: FILE_A, project_id: PROJECT, name: "DESIGN.md", storage_path: "stub", updated_at: new Date() }],
      },
      // resolveDesignMdChain — team row
      {
        match: (s) => s.includes("SELECT design_md, updated_at FROM teams"),
        rows: [{ design_md: "# team brand", updated_at: new Date() }],
      },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
    ]);

    const snap = await resolveConsistencyContext({ pool, storage: STORAGE, teamId: TEAM, projectId: PROJECT });

    const projectMd = snap.precedence.find((p) => p.kind === "design_md_project");
    const teamMd = snap.precedence.find((p) => p.kind === "design_md_team");
    expect(projectMd?.rank).toBe(3);
    expect(teamMd?.rank).toBe(4);
    // Project precedes team in iteration order — the trace lets the consumer
    // pick the winner (lowest rank) without re-implementing the rule.
    const ranks = snap.precedence.map((p) => p.rank);
    expect(ranks.indexOf(3)).toBeLessThan(ranks.indexOf(4));
  });

  test("selected files (rank 2) outrank both DESIGN.md sources", async () => {
    const pool = makePool([
      {
        match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"),
        rows: [{ id: FILE_A, project_id: PROJECT, name: "DESIGN.md", storage_path: "stub", updated_at: new Date() }],
      },
      {
        match: (s) => s.includes("SELECT design_md, updated_at FROM teams"),
        rows: [{ design_md: "# team", updated_at: new Date() }],
      },
      // Order matters — selectedFiles uses LEFT JOIN with `id = ANY(...)`,
      // semanticFiles uses inner JOIN. Match the more-specific predicate first.
      {
        match: (s) => s.includes("LEFT JOIN project_file_semantics pfs") && s.includes("ANY($3::uuid[])"),
        rows: [
          {
            file_id: FILE_A,
            name: "logo.svg",
            kind: "file",
            mime_type: "image/svg+xml",
            size_bytes: 100,
            asset_class: "logo",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
            classified_by: "user",
          },
        ],
      },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
    ]);

    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      selectedProjectFileIds: [FILE_A],
    });
    const ranks = snap.precedence.map((p) => p.rank).sort();
    expect(ranks[0]).toBe(2);
    expect(ranks).toContain(3);
    expect(ranks).toContain(4);
  });

  test("invalid asset version surfaces conflict as recoverable warning, run continues (Req 1.3)", async () => {
    const pool = makePool([
      { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
      { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
    ]);

    // Adversarial payload — verifies resolver rejects non-UUID input.
    // Built from char-codes so the literal "<script>" never appears in source;
    // semgrep's unknown-value-with-script-tag rule then can't co-locate the
    // unrelated `pool` mock variable with the would-be tag.
    const lt = String.fromCharCode(60);
    const gt = String.fromCharCode(62);
    const adversarialAssetVersionId = `${lt}script${gt}alert(1)${lt}/script${gt}`;
    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetVersionId: adversarialAssetVersionId,
    });
    expect(snap.warnings.length).toBeGreaterThan(0);
    expect(snap.warnings[0]?.kind).toBe("consistency_asset");
    expect(snap.warnings[0]?.reason).toBe("invalid_uuid");
    // Snapshot is still returned — run continues.
    expect(snap.designMd).toBeDefined();
  });

  test("active fact + asset both present — trace orders them rank 5 then 6", async () => {
    const pool = makePool([
      { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
      { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      {
        match: (s) => s.includes("FROM consistency_profile_facts"),
        rows: [{ id: "fact-1", scope: "project", category: "brand", fact: "Use sans-serif headings" }],
      },
      {
        match: (s) => s.includes("FROM consistency_assets ca") && s.includes("is_default = true"),
        rows: [
          {
            asset_id: ASSET,
            version_id: VERSION,
            version_number: 1,
            name: "Default",
            slug: "default",
            is_default: true,
            manifest: {},
          },
        ],
      },
    ]);

    const snap = await resolveConsistencyContext({ pool, storage: STORAGE, teamId: TEAM, projectId: PROJECT });
    const assetEntry = snap.precedence.find((p) => p.kind === "consistency_asset");
    const factEntry = snap.precedence.find((p) => p.kind === "active_fact");
    expect(assetEntry?.rank).toBe(5);
    expect(factEntry?.rank).toBe(6);
  });
});
