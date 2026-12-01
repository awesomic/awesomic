import { afterEach, describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";

// The decoder is not under test: a tiny design with no raster assets.
mock.module("@/figma/fig-decode.ts", () => ({ decodeFig: async () => ({ nodes: [{}] }) }));
mock.module("@/figma/fig-artifacts.ts", () => ({
  buildFigArtifacts: () => ({ indexMarkdown: "# Index", structureJson: "{}", assets: [] }),
}));
const { extractFigArtifacts } = await import("../fig-extract-service.ts");

const PROJECT = "22222222-2222-4222-8222-222222222222";
const OWED_MARK_SQL = "jsonb_build_object($2::text, skipped.version_id::text)";
const source = {
  id: "33333333-3333-4333-8333-333333333333",
  projectId: PROJECT,
  teamId: "44444444-4444-4444-8444-444444444444",
  name: "Landing.fig",
  storagePath: "source-key",
  parentFolderId: null,
  uploadedBy: null,
};

function fixture() {
  const sqls: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    sqls.push({ sql, params });
    return { rows: [], rowCount: 1 };
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;
  const storage = {
    getStream: async () => new Response(new Uint8Array([1, 2, 3])).body,
    put: async () => ({ etag: "etag" }),
  } as unknown as StorageDriver;
  const insertedNames = () =>
    sqls.filter(({ sql }) => sql.includes("INSERT INTO project_files")).map(({ params }) => params[3]);
  return { pool, storage, sqls, insertedNames };
}

afterEach(() => configureDriveWriteThrough(null));

describe("Figma artifacts on a project VM", () => {
  test("an awake VM gets every artifact on its Drive, never over an agent's Drive-only file", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const agent = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    await agent.writeFile("Landing — structure.json", new TextEncoder().encode("agent work"));
    await agent.release();
    const f = fixture();
    await extractFigArtifacts(f.pool, f.storage, source);
    expect(f.insertedNames()).toEqual(["Landing — figma-index.md", "Landing — structure (1).json"]);
    expect(fake.paths(PROJECT)).toEqual([
      "Landing — figma-index.md",
      "Landing — structure (1).json",
      "Landing — structure.json",
    ]);
    expect(new TextDecoder().decode(fake.fileBytes(PROJECT, "Landing — structure.json") ?? undefined)).toBe(
      "agent work",
    );
    expect(f.sqls.some(({ sql }) => sql.includes(OWED_MARK_SQL))).toBe(false);
  });

  test("a sleeping VM is never woken: every artifact is saved owed", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    fake.state.unavailable = true;
    const f = fixture();
    await extractFigArtifacts(f.pool, f.storage, source);
    expect(f.insertedNames()).toEqual(["Landing — figma-index.md", "Landing — structure.json"]);
    expect(fake.state.openInputs.map((input) => input.ifAwake)).toEqual([true, true]);
    expect(f.sqls.filter(({ sql }) => sql.includes(OWED_MARK_SQL))).toHaveLength(2);
  });
});
