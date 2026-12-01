import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetProjectsConfigForTesting } from "@/config/projects-config.ts";
import { resetStorageDriverForTesting } from "@/storage/index.ts";
import { buildDesignMdFromUrl, createDesignMdRoutes } from "../design-md.ts";

describe("buildDesignMdFromUrl", () => {
  test("creates a usable DESIGN.md from fetched URL metadata", () => {
    const md = buildDesignMdFromUrl(new URL("https://example.com/product"), {
      domain: "example.com",
      title: "Example Product",
      description: "A focused page for launch teams.",
      image: "https://example.com/hero.png",
      favicon: "https://example.com/favicon.ico",
      brand_identity: {
        theme_color: "#0f172a",
        typography: ["Inter", "Inter Display"],
        logo: "https://example.com/logo.svg",
        icons: ["https://example.com/apple-touch.png"],
      },
      fetched_at: "2026-04-27T12:00:00.000Z",
    });

    expect(md).toContain("# DESIGN.md");
    expect(md).toContain("Example Product");
    expect(md).toContain("https://example.com/product");
    expect(md).toContain("A focused page for launch teams.");
    expect(md).toContain("https://example.com/hero.png");
    expect(md).toContain("Generated from web metadata on 2026-04-27T12:00:00.000Z.");
    expect(md).toContain("## Brand Identity Snapshot");
    expect(md).toContain("Logo / mark: https://example.com/logo.svg");
    expect(md).toContain("Theme color: #0f172a");
    // Sync HTTP draft must NOT speculate on the brand palette — that is the
    // background crawl's job (see lib/url-import/llm-design-md.ts).
    expect(md).toContain("Palette: pending live-DOM crawl");
    expect(md).not.toMatch(/Main colors detected: #/);
    expect(md).toContain("Typography detected: Inter, Inter Display");
    expect(md).toContain("## Reference Fidelity Contract");
    expect(md).toContain("Preserve the source site's recognizable layout rhythm");
    expect(md).toContain("does not mean replacing the visual system with an unrelated dark");
  });

  test("falls back to the domain when metadata is sparse", () => {
    const md = buildDesignMdFromUrl(new URL("https://example.com"), {
      domain: "example.com",
      favicon: "https://example.com/favicon.ico",
      fetched_at: "2026-04-27T12:00:00.000Z",
      error: "http_403",
    });

    expect(md).toContain("example.com");
    expect(md).toContain("The source page did not expose a readable meta description.");
    expect(md).toContain("Fetch note: http_403.");
  });
});

describe("createProjectDesignMdFromUrl route", () => {
  test("is mounted through project access and rejects private URL input before writing", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: "team-1",
                status: "active",
                visibility: "private",
                default_access: "none",
                created_by: "user-1",
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const redis = { incr: async () => 1, expire: async () => 1 };
    const routes = createDesignMdRoutes({ pool: pool as never, redis: redis as never });

    await expect(
      routes.createProjectDesignMdFromUrl(
        new Request(`http://localhost/projects/${projectId}/design-md/from-url`, {
          method: "POST",
          body: JSON.stringify({ url: "http://127.0.0.1" }),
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
      ),
    ).rejects.toThrow(/not permitted/);
  });
});

describe("cross-team collaborator design-md", () => {
  const projectId = "22222222-2222-4222-8222-222222222222";
  const projectTeamId = "33333333-3333-4333-8333-333333333333";
  const ownTeamId = "44444444-4444-4444-8444-444444444444";
  const collaboratorCtx = {
    userId: "collab-1",
    email: "talent@example.com",
    name: "Talent",
    userRole: "user" as const,
    sessionToken: "token",
    teamId: ownTeamId,
    teamName: "Talent team",
    teamRole: "owner" as const,
  };

  function accessQuery(sql: string): { rows: unknown[] } | null {
    if (sql.includes("FROM projects") && sql.includes("status")) {
      return {
        rows: [
          {
            id: projectId,
            team_id: projectTeamId,
            status: "active",
            visibility: "private",
            default_access: "view",
            created_by: "client-owner",
          },
        ],
      };
    }
    if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "editor" }] };
    // The cross-team collaborator still belongs to the project's team.
    if (sql.includes("AS has_project_team_membership")) {
      return { rows: [{ has_project_team_membership: true, has_task_as_creator: false }] };
    }
    if (sql.includes("FROM tasks")) return { rows: [{ exists: false }] };
    return null;
  }

  test("GET resolves the chain against the project's team, not the caller's", async () => {
    const chainParams: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        const access = accessQuery(sql);
        if (access) return access;
        if (sql.includes("kind = 'design_md'") || sql.includes("FROM teams")) {
          chainParams.push(params);
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const routes = createDesignMdRoutes({ pool: pool as never, redis: {} as never });

    const res = await routes.getProjectDesignMd(
      new Request(`http://localhost/projects/${projectId}/design-md`),
      collaboratorCtx,
    );

    expect(res.status).toBe(200);
    expect(chainParams.length).toBeGreaterThan(0);
    for (const params of chainParams) {
      expect(params).toContain(projectTeamId);
      expect(params).not.toContain(ownTeamId);
    }
  });

  test("PUT stores the DESIGN.md under the project's team storage prefix", async () => {
    const root = await mkdtemp(join(tmpdir(), "design-md-test-"));
    const previousRoot = process.env.PROJECTS_STORAGE_ROOT;
    process.env.PROJECTS_STORAGE_ROOT = root;
    resetProjectsConfigForTesting();
    resetStorageDriverForTesting();
    try {
      const fileInserts: unknown[][] = [];
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.includes("FROM project_file_versions")) return { rows: [{ v: 1 }] };
          if (sql.includes("INSERT INTO project_files")) fileInserts.push(params);
          if (sql.startsWith("SELECT * FROM project_files")) return { rows: [{ id: params[0] }] };
          return { rows: [] };
        },
        release: () => {},
      };
      const pool = {
        query: async (sql: string) => {
          const access = accessQuery(sql);
          if (access) return access;
          throw new Error(`unexpected query: ${sql}`);
        },
        connect: async () => client,
      };
      const routes = createDesignMdRoutes({ pool: pool as never, redis: {} as never });

      const res = await routes.putProjectDesignMd(
        new Request(`http://localhost/projects/${projectId}/design-md`, {
          method: "PUT",
          body: JSON.stringify({ content: "# Brand" }),
        }),
        collaboratorCtx,
      );

      expect(res.status).toBe(201);
      const storagePath = fileInserts[0]?.[3];
      expect(storagePath).toStartWith(`teams/${projectTeamId}/projects/${projectId}/`);
    } finally {
      if (previousRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
      else process.env.PROJECTS_STORAGE_ROOT = previousRoot;
      resetProjectsConfigForTesting();
      resetStorageDriverForTesting();
      await rm(root, { recursive: true, force: true });
    }
  });
});
