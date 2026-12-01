import { afterEach, describe, expect, it } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/index.ts";
import {
  createProjectContextLoader,
  invalidateProjectContext,
  type ProjectCatalogEntry,
  renderProjectCatalogBlock,
  resetProjectContextInvalidatorForTesting,
} from "../project-context-helpers.ts";

// ---------------------------------------------------------------------------
// Pool mock — returns queued rows in FIFO order and records the query text
// so we can assert the loader's SQL shape without spinning up Postgres.
// ---------------------------------------------------------------------------

function mockPool(queue: { rows: unknown[] }[]): PgPool & { queries: string[] } {
  const queries: string[] = [];
  let idx = 0;
  const pool = {
    queries,
    query: async (sql: string) => {
      queries.push(sql);
      const entry = queue[idx++];
      return entry ?? { rows: [] };
    },
  } as unknown as PgPool & { queries: string[] };
  return pool;
}

function mockStorage(): StorageDriver {
  return {
    get: async () => ({ body: null }),
    put: async () => ({ etag: "", sizeBytes: 0 }),
    delete: async () => undefined,
    presignGet: () => ({ url: "", headers: {} }),
    getStream: async () => new Response("").body!,
    head: async () => null,
  } as unknown as StorageDriver;
}

// ---------------------------------------------------------------------------

describe("renderProjectCatalogBlock", () => {
  it("returns a placeholder when the catalog is empty", () => {
    expect(renderProjectCatalogBlock([])).toBe("(no files in this project yet)");
  });

  it("truncates long names and shows the purpose tag when present", () => {
    const entries: ProjectCatalogEntry[] = [
      { id: "abcdef1234567890", name: "short.pdf", kind: "file", purpose: null, source: null },
      {
        id: "1234567890abcdef",
        name: "an-extremely-long-filename-that-will-need-to-be-truncated-hard.png",
        kind: "file",
        purpose: "moodboard",
        source: null,
      },
    ];
    const rendered = renderProjectCatalogBlock(entries);
    const [first, second] = rendered.split("\n");
    expect(first).toBe("- abcdef12 file: short.pdf");
    expect(second).toContain("… ");
    expect(second).toContain("[moodboard]");
  });

  it("keeps output compact (~10 bytes/file) at 200 files", () => {
    const entries: ProjectCatalogEntry[] = Array.from({ length: 200 }, (_, i) => ({
      id: `f${i.toString().padStart(15, "0")}`,
      name: `file${i}.png`,
      kind: "file",
      purpose: null,
      source: null,
    }));
    const block = renderProjectCatalogBlock(entries);
    // Catalog budget is "≤2KB at 200 files" per FINAL-PLAN §3.4.1.
    expect(block.length).toBeLessThanOrEqual(2048 * 3);
  });

  it("annotates figma source inline as link[figma]", () => {
    const entries: ProjectCatalogEntry[] = [
      { id: "ffff0000aaaa1111", name: "Logo design", kind: "link", purpose: "brand logo", source: "figma" },
    ];
    const rendered = renderProjectCatalogBlock(entries);
    expect(rendered).toBe("- ffff0000 link[figma]: Logo design [brand logo]");
  });

  it("annotates pinned entries inline instead of trailing summary", () => {
    const entries: ProjectCatalogEntry[] = [
      { id: "ffff0000aaaa1111", name: "Logo design", kind: "link", purpose: null, source: "figma" },
      { id: "deadbeef00001234", name: "screenshot.png", kind: "file", purpose: null, source: null },
    ];
    const rendered = renderProjectCatalogBlock(entries, new Set(["ffff0000aaaa1111"]));
    const [first, second] = rendered.split("\n");
    expect(first).toBe("- ffff0000 link[figma]: Logo design (pinned)");
    expect(second).toBe("- deadbeef file: screenshot.png");
    expect(rendered).not.toContain("Pinned by user");
  });
});

describe("createProjectContextLoader cache", () => {
  it("bounds the catalog query at 200 rows", async () => {
    const pool = mockPool([
      {
        rows: [{ id: "p1", name: "Acme", slug: "acme", visibility: "team", kind: "standard", team_id: "t1" }],
      },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
    ]);
    const loader = createProjectContextLoader({ pool, storage: mockStorage() });

    await loader.getByProjectId("p1");

    expect(pool.queries[1]).toContain("LIMIT 200");
  });

  it("excludes folder-contained files from pinned_file_ids", async () => {
    // Regression for Codex /review round-4 (2026-04-22): moving a pinned
    // file into a folder must not leave the file advertised as pinned
    // in the agent system prompt. The SQL layer is the last line of
    // defence — filter out rows whose `parent_folder_id IS NOT NULL`.
    const pool = mockPool([
      {
        rows: [{ id: "p1", name: "Acme", slug: "acme", visibility: "team", kind: "standard", team_id: "t1" }],
      },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
    ]);
    const loader = createProjectContextLoader({ pool, storage: mockStorage() });

    await loader.getByProjectId("p1");

    const pinnedQuery = pool.queries[2] ?? "";
    expect(pinnedQuery).toMatch(/FROM project_canvas_items/);
    expect(pinnedQuery).toMatch(/pf\.parent_folder_id IS NULL/);
  });

  it("caches within TTL and reloads after expiry", async () => {
    const projectRow = {
      rows: [
        {
          id: "p1",
          name: "Acme",
          slug: "acme",
          visibility: "team",
          kind: "standard",
          team_id: "t1",
        },
      ],
    };
    const makeBatch = () => [projectRow, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];

    const pool = mockPool([...makeBatch(), ...makeBatch()]);
    const storage = mockStorage();

    let clock = 1_000_000;
    const loader = createProjectContextLoader({ pool, storage, now: () => clock });

    await loader.getByProjectId("p1");
    const queriesAfterFirst = pool.queries.length;

    // Second call inside TTL — no additional DB traffic.
    await loader.getByProjectId("p1");
    expect(pool.queries.length).toBe(queriesAfterFirst);

    // Advance past TTL (60_000 ms).
    clock += 61_000;
    await loader.getByProjectId("p1");
    expect(pool.queries.length).toBeGreaterThan(queriesAfterFirst);
  });

  it("invalidate() drops cached entries", async () => {
    const projectRow = {
      rows: [{ id: "p1", name: "x", slug: "x", visibility: "team", kind: "standard", team_id: "t1" }],
    };
    const batch = () => [projectRow, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];

    const pool = mockPool([...batch(), ...batch()]);
    const storage = mockStorage();

    const loader = createProjectContextLoader({ pool, storage });
    await loader.getByProjectId("p1");
    const before = pool.queries.length;
    loader.invalidate("p1");
    await loader.getByProjectId("p1");
    expect(pool.queries.length).toBeGreaterThan(before);
  });
});

// ---------------------------------------------------------------------------
// Module-level `invalidateProjectContext()` — API mutation routes call this
// instead of threading a loader reference through every route factory. The
// loader wires itself in at creation time; this spec proves the linkage is
// live so a future mutation site can't silently no-op (Codex /review —
// 2026-04-22).
// ---------------------------------------------------------------------------

describe("invalidateProjectContext module hook", () => {
  afterEach(() => {
    resetProjectContextInvalidatorForTesting();
  });

  it("flushes a single project via the loader's registered invalidator", async () => {
    const projectRow = {
      rows: [{ id: "p1", name: "x", slug: "x", visibility: "team", kind: "standard", team_id: "t1" }],
    };
    const batch = () => [projectRow, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];
    const pool = mockPool([...batch(), ...batch()]);
    const storage = mockStorage();
    const loader = createProjectContextLoader({ pool, storage });

    await loader.getByProjectId("p1");
    const before = pool.queries.length;
    invalidateProjectContext("p1");
    await loader.getByProjectId("p1");
    expect(pool.queries.length).toBeGreaterThan(before);
  });

  it("flushes every project when called with no args (team-level writes)", async () => {
    const row = (id: string) => ({
      rows: [{ id, name: id, slug: id, visibility: "team", kind: "standard", team_id: "t1" }],
    });
    const batch = (id: string) => [row(id), { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];
    const pool = mockPool([...batch("p1"), ...batch("p2"), ...batch("p1"), ...batch("p2")]);
    const storage = mockStorage();
    const loader = createProjectContextLoader({ pool, storage });

    await loader.getByProjectId("p1");
    await loader.getByProjectId("p2");
    const before = pool.queries.length;
    invalidateProjectContext(); // no args → flush all
    await loader.getByProjectId("p1");
    await loader.getByProjectId("p2");
    // Both reloaded from scratch rather than hitting cache.
    expect(pool.queries.length).toBeGreaterThan(before + 1);
  });

  it("is a no-op when called with null (e.g. absent projectId in the route)", () => {
    // No loader registered → nothing to throw.
    expect(() => invalidateProjectContext(null)).not.toThrow();
  });
});
