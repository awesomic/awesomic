import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { resetStorageDriverForTesting } from "@/storage/index.ts";
import { createDesignMdRoutes } from "../design-md.ts";
import { writeProjectDesignMdFromCrawl } from "../design-md-write.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";

/** A pool whose one client tracks BEGIN..COMMIT and answers the DESIGN.md write's queries. */
function designMdPool(existingName: string | null = null) {
  const db = { inTransaction: false, committed: false };
  const query = async (sql: string) => {
    if (existingName && sql.includes("kind = 'design_md'") && sql.includes("FOR UPDATE")) {
      return {
        rows: [{ id: "f", name: existingName, parent_folder_id: null, metadata: {}, current_version_id: "v1" }],
      };
    }
    if (sql === "BEGIN") db.inTransaction = true;
    if (sql === "COMMIT") {
      db.inTransaction = false;
      db.committed = true;
    }
    if (sql === "ROLLBACK") db.inTransaction = false;
    if (sql.includes("FROM projects")) {
      return {
        rows: [
          {
            id: PROJECT,
            team_id: "team-1",
            status: "active",
            visibility: "private",
            default_access: "none",
            created_by: "user-1",
          },
        ],
      };
    }
    if (sql.includes("COALESCE(MAX(version_number)")) return { rows: [{ v: 1 }] };
    if (sql.includes("SELECT * FROM project_files")) return { rows: [{ id: "f" }] };
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;
  return { db, pool };
}

let storageRoot = "";
const previousRoot = process.env.PROJECTS_STORAGE_ROOT;

afterEach(() => {
  configureDriveWriteThrough(null);
  if (previousRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
  else process.env.PROJECTS_STORAGE_ROOT = previousRoot;
  resetStorageDriverForTesting();
  if (storageRoot) rmSync(storageRoot, { recursive: true, force: true });
});

function useTempStorage() {
  storageRoot = mkdtempSync(join(tmpdir(), "design-md-drive-"));
  process.env.PROJECTS_STORAGE_ROOT = storageRoot;
  resetStorageDriverForTesting();
}

describe("DESIGN.md writes on a project VM", () => {
  test("the crawl writer opens the Drive and refreshes Files outside its transaction", async () => {
    useTempStorage();
    const { db, pool } = designMdPool();
    const { fake, steps } = configureProbedDriveWrite(() => db.inTransaction);
    const bytesLocked: boolean[] = [];
    fake.state.beforeWriteFile = async () => {
      bytesLocked.push(db.inTransaction);
    };
    await writeProjectDesignMdFromCrawl(pool, PROJECT, "# Design", null);
    expect(db.committed).toBe(true);
    expect(fake.paths(PROJECT)).toEqual(["DESIGN.md"]);
    // A slow Drive never holds the DESIGN.md row lock: its bytes land before the transaction opens.
    expect(bytesLocked).toEqual([false]);
    expect(steps).toEqual([
      { step: "bootstrap", locked: false },
      { step: "refresh", locked: false },
    ]);
  });

  test("the crawl writer never wakes a sleeping VM: DESIGN.md is saved owed", async () => {
    useTempStorage();
    const { db, pool } = designMdPool();
    const sqls: string[] = [];
    const client = await pool.connect();
    pool.connect = (async () => ({
      ...client,
      query: (sql: string) => {
        sqls.push(sql);
        return client.query(sql);
      },
    })) as never;
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    fake.state.unavailable = true;
    await writeProjectDesignMdFromCrawl(pool, PROJECT, "# Design", null);
    expect(db.committed).toBe(true);
    expect(fake.state.openInputs.map((input) => input.ifAwake)).toEqual([true]);
    expect(sqls.filter((sql) => sql.includes("jsonb_build_object($2::text, skipped.version_id::text)"))).toHaveLength(
      1,
    );
  });

  test("a renamed project DESIGN.md is rewritten in place on the Drive by the crawl and the editor", async () => {
    useTempStorage();
    const { pool } = designMdPool("Brand guide.md");
    const { fake } = configureProbedDriveWrite(() => false);
    await writeProjectDesignMdFromCrawl(pool, PROJECT, "# Crawl", null);
    expect(fake.paths(PROJECT)).toEqual(["Brand guide.md"]);
    const routes = createDesignMdRoutes({ pool, redis: {} as never });
    const response = await routes.putProjectDesignMd(
      new Request(`http://localhost/projects/${PROJECT}/design-md`, {
        method: "PUT",
        headers: { "If-Match": "v1" },
        body: JSON.stringify({ content: "# Editor" }),
      }),
      {
        userId: "user-1",
        email: "owner@example.com",
        name: "Owner",
        userRole: "user",
        sessionToken: "token",
        teamId: "team-1",
        teamName: "Team",
        teamRole: "owner",
      },
    );
    expect(response.status).toBeLessThan(300);
    expect(fake.paths(PROJECT)).toEqual(["Brand guide.md"]);
    expect(new TextDecoder().decode(fake.fileBytes(PROJECT, "Brand guide.md") ?? undefined)).toBe("# Editor");
  });

  test("the DESIGN.md editor save opens the Drive and refreshes Files outside its transaction", async () => {
    useTempStorage();
    const { db, pool } = designMdPool();
    const { fake, steps } = configureProbedDriveWrite(() => db.inTransaction);
    const bytesLocked: boolean[] = [];
    fake.state.beforeWriteFile = async () => {
      bytesLocked.push(db.inTransaction);
    };
    const routes = createDesignMdRoutes({ pool, redis: {} as never });
    const response = await routes.putProjectDesignMd(
      new Request(`http://localhost/projects/${PROJECT}/design-md`, {
        method: "PUT",
        body: JSON.stringify({ content: "# Design" }),
      }),
      {
        userId: "user-1",
        email: "owner@example.com",
        name: "Owner",
        userRole: "user",
        sessionToken: "token",
        teamId: "team-1",
        teamName: "Team",
        teamRole: "owner",
      },
    );
    expect(response.status).toBe(201);
    expect(fake.paths(PROJECT)).toEqual(["DESIGN.md"]);
    // A slow Drive never holds the DESIGN.md row lock: its bytes land before the transaction opens.
    expect(bytesLocked).toEqual([false]);
    expect(steps).toEqual([
      { step: "bootstrap", locked: false },
      { step: "refresh", locked: false },
    ]);
  });
});
