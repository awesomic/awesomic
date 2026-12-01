/**
 * Pure unit tests for consistency-helpers — verifies wrapping of
 * resolveDesignMdChain, precedence trace, JSONB guard, and warning
 * surfacing without hitting a real DB.
 */

import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { renderConsistencyPolicyBlock, resolveConsistencyContext } from "../consistency-helpers.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const ASSET = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";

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

describe("resolveConsistencyContext", () => {
  test("happy path: design-md + semantics + active facts + default asset, builds precedence trace", async () => {
    const pool = makePool([
      // resolveDesignMdChain — project file
      { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
      // resolveDesignMdChain — team row
      {
        match: (s) => s.includes("SELECT design_md, updated_at FROM teams"),
        rows: [{ design_md: "# team brand", updated_at: "2026-04-30T00:00:00Z" }],
      },
      // semanticFiles
      {
        match: (s) => s.includes("JOIN project_file_semantics pfs"),
        rows: [
          {
            file_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            name: "logo.svg",
            kind: "file",
            mime_type: "image/svg+xml",
            size_bytes: 1234,
            asset_class: "logo",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
            classified_by: "user",
          },
        ],
      },
      // active facts
      {
        match: (s) => s.includes("FROM consistency_profile_facts"),
        rows: [
          {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            scope: "project",
            category: "brand",
            fact: "Always use sans-serif headings",
          },
        ],
      },
      // selectedAsset (default)
      {
        match: (s) => s.includes("FROM consistency_assets ca") && s.includes("is_default = true"),
        rows: [
          {
            asset_id: ASSET,
            version_id: VERSION,
            version_number: 3,
            name: "Awesomic Brand",
            slug: "awesomic",
            is_default: true,
            // JSONB returned as object — manifest_summary should pass through.
            manifest: { palette: ["#FF0000"] },
          },
        ],
      },
    ]);

    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
    });

    expect(snap.designMd.chain.length).toBe(1);
    expect(snap.designMd.chain[0]?.level).toBe("team");
    expect(snap.semanticFiles.length).toBe(1);
    expect(snap.semanticFiles[0]?.asset_class).toBe("logo");
    expect(snap.selectedAsset?.asset_version_id).toBe(VERSION);
    expect(snap.selectedAsset?.is_default).toBe(true);
    expect(snap.selectedAsset?.manifest_summary).toEqual({ palette: ["#FF0000"] });
    expect(snap.activeFacts.length).toBe(1);
    expect(snap.warnings).toEqual([]);

    const ranks = snap.precedence.map((p) => p.rank).sort();
    expect(ranks).toEqual([4, 5, 6]); // team md, asset, fact (no project md, no selectedFiles)
  });

  test("invalid consistencyAssetVersionId surfaces a warning, not a throw", async () => {
    const pool = makePool([
      { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
      { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
    ]);

    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetVersionId: "not-a-uuid",
    });
    expect(snap.selectedAsset).toBeNull();
    expect(snap.warnings).toEqual([{ kind: "consistency_asset", ref: "not-a-uuid", reason: "invalid_uuid" }]);
  });

  test("JSONB string manifest is parsed (§4 #12 guard)", async () => {
    const pool = makePool([
      { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
      { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
      {
        match: (s) => s.includes("FROM consistency_asset_versions cav"),
        rows: [
          {
            asset_id: ASSET,
            version_id: VERSION,
            version_number: 1,
            name: "X",
            slug: "x",
            is_default: false,
            manifest: '{"k":"v"}',
          },
        ],
      },
    ]);
    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetVersionId: VERSION,
    });
    expect(snap.selectedAsset?.manifest_summary).toEqual({ k: "v" });
  });

  test("v1.1 folder-scope DESIGN.md is queried only when folderId is a valid UUID", async () => {
    const FOLDER = "55555555-5555-4555-8555-555555555555";
    const calls: string[] = [];
    const pool = makePool([
      // Resolver issues the folder query first when folderId is set.
      {
        match: (s) => {
          if (s.includes("parent_folder_id = $2") && s.includes("kind = 'design_md'")) {
            calls.push("folder");
            return true;
          }
          return false;
        },
        rows: [],
      },
      {
        match: (s) => {
          if (s.includes("parent_folder_id IS NULL") && s.includes("kind = 'design_md'")) {
            calls.push("project");
            return true;
          }
          return false;
        },
        rows: [],
      },
      { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
      { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
      { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
    ]);

    await resolveConsistencyContext({ pool, storage: STORAGE, teamId: TEAM, projectId: PROJECT, folderId: FOLDER });
    expect(calls).toEqual(["folder", "project"]);

    // Garbage folderId is dropped — only project + team consulted.
    calls.length = 0;
    await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      folderId: "not-a-uuid",
    });
    expect(calls).toEqual(["project"]);
  });
});

describe("renderConsistencyPolicyBlock", () => {
  test("emits policy bullets even with an empty snapshot", () => {
    const block = renderConsistencyPolicyBlock({
      designMd: { effective: "", chain: [] },
      semanticFiles: [],
      selectedFiles: [],
      selectedAsset: null,
      activeFacts: [],
      precedence: [],
      warnings: [],
    });
    expect(block).toContain("Consistency policy");
    expect(block).toContain("Strict-reuse assets");
    expect(block).toContain("record_project_file_usage");
  });

  test("renders selected asset, semantic files, facts, and warnings", () => {
    const block = renderConsistencyPolicyBlock({
      designMd: { effective: "", chain: [] },
      semanticFiles: [
        {
          file_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          name: "logo.svg",
          kind: "file",
          mime_type: "image/svg+xml",
          size_bytes: 1234,
          asset_class: "logo",
          authority: "strict_reuse",
          reuse_policy: "strict_reuse",
          classified_by: "user",
        },
      ],
      selectedFiles: [],
      selectedAsset: {
        asset_id: ASSET,
        asset_version_id: VERSION,
        version_number: 2,
        name: "Acme",
        slug: "acme",
        is_default: false,
        manifest_summary: null,
      },
      activeFacts: [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          scope: "project",
          category: "voice",
          fact: "Friendly tone, never corporate jargon.",
        },
      ],
      precedence: [],
      warnings: [{ kind: "consistency_asset", ref: "x", reason: "not_found" }],
    });
    expect(block).toContain("Selected consistency asset");
    expect(block).toContain("Acme");
    expect(block).toContain("logo/strict_reuse/strict_reuse");
    expect(block).toContain("(voice) Friendly tone");
    expect(block).toContain("Source warnings");
    expect(block).toContain("not_found");
  });
});
