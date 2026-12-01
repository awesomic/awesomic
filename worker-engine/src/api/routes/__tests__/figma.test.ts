/**
 * Figma routes — path-shape + query-param tests.
 *
 * Covers the new endpoints reviewers asked for proof on:
 *   GET    /projects/:project_id/figma-files/:file_id/frames
 *   POST   /projects/:project_id/figma-files/:file_id/refresh
 *   GET    /projects/:project_id/figma-files/:file_id/frames/:node_id/preview
 *
 * The actual handlers live inside `createFigmaRoutes(pool)` closures and
 * need DB + project-access middleware to exercise — those land in the
 * integration suite. Here we lock the wire shape (regex captures) and the
 * query-param validator so a path tweak or a malformed input gets caught
 * before it ships.
 */

import { describe, expect, test } from "bun:test";
import {
  createFigmaRoutes,
  FIGMA_FILES_PATH_RE,
  FIGMA_FRAMES_PATH_RE,
  FIGMA_PREVIEW_PATH_RE,
  FIGMA_REFRESH_PATH_RE,
  parsePreviewQueryParams,
} from "../figma.ts";

// Pick UUIDs with letters so toUpperCase() actually changes them — a
// digits-only fixture would silently bypass the case-sensitivity check.
const PROJECT = "deadbeef-cafe-babe-1234-1234567890ab";
const FILE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("figma route paths", () => {
  describe("FIGMA_FILES_PATH_RE", () => {
    test("captures project_id from POST /figma-files", () => {
      const m = `/projects/${PROJECT}/figma-files`.match(FIGMA_FILES_PATH_RE);
      expect(m?.[1]).toBe(PROJECT);
    });

    test("tolerates trailing slash", () => {
      const m = `/projects/${PROJECT}/figma-files/`.match(FIGMA_FILES_PATH_RE);
      expect(m?.[1]).toBe(PROJECT);
    });

    test("rejects /api prefix (worker mounts unprefixed)", () => {
      expect(`/api/projects/${PROJECT}/figma-files`.match(FIGMA_FILES_PATH_RE)).toBeNull();
    });

    test("rejects non-uuid project ids", () => {
      expect("/projects/not-a-uuid/figma-files".match(FIGMA_FILES_PATH_RE)).toBeNull();
      expect(`/projects/${PROJECT.toUpperCase()}/figma-files`.match(FIGMA_FILES_PATH_RE)).toBeNull();
    });

    test("doesn't match the deeper /frames or /refresh routes", () => {
      expect(`/projects/${PROJECT}/figma-files/${FILE}/frames`.match(FIGMA_FILES_PATH_RE)).toBeNull();
      expect(`/projects/${PROJECT}/figma-files/${FILE}/refresh`.match(FIGMA_FILES_PATH_RE)).toBeNull();
    });
  });

  describe("FIGMA_FRAMES_PATH_RE", () => {
    test("captures both project_id and file_id", () => {
      const m = `/projects/${PROJECT}/figma-files/${FILE}/frames`.match(FIGMA_FRAMES_PATH_RE);
      expect(m?.[1]).toBe(PROJECT);
      expect(m?.[2]).toBe(FILE);
    });

    test("rejects missing file_id segment", () => {
      expect(`/projects/${PROJECT}/figma-files/frames`.match(FIGMA_FRAMES_PATH_RE)).toBeNull();
    });

    test("doesn't accidentally swallow the preview path", () => {
      const path = `/projects/${PROJECT}/figma-files/${FILE}/frames/1-2/preview`;
      expect(path.match(FIGMA_FRAMES_PATH_RE)).toBeNull();
    });
  });

  describe("FIGMA_REFRESH_PATH_RE", () => {
    test("captures both ids", () => {
      const m = `/projects/${PROJECT}/figma-files/${FILE}/refresh`.match(FIGMA_REFRESH_PATH_RE);
      expect(m?.[1]).toBe(PROJECT);
      expect(m?.[2]).toBe(FILE);
    });

    test("rejects /refresh on the collection path", () => {
      expect(`/projects/${PROJECT}/figma-files/refresh`.match(FIGMA_REFRESH_PATH_RE)).toBeNull();
    });
  });

  describe("FIGMA_PREVIEW_PATH_RE", () => {
    test("captures project_id, file_id, and node_id_safe", () => {
      const m = `/projects/${PROJECT}/figma-files/${FILE}/frames/17-3/preview`.match(FIGMA_PREVIEW_PATH_RE);
      expect(m?.[1]).toBe(PROJECT);
      expect(m?.[2]).toBe(FILE);
      expect(m?.[3]).toBe("17-3");
    });

    test("accepts complex safe node ids (digits, dashes, underscores)", () => {
      const m = `/projects/${PROJECT}/figma-files/${FILE}/frames/I123-456_7/preview`.match(FIGMA_PREVIEW_PATH_RE);
      expect(m?.[3]).toBe("I123-456_7");
    });

    test("rejects raw `:` in node id (must be URL-safe form)", () => {
      // Browsers would encode `:` as %3A; the captured group rejects it
      // either way — both decoded and encoded forms fail the [A-Za-z0-9_-]
      // class.
      expect(`/projects/${PROJECT}/figma-files/${FILE}/frames/1:2/preview`.match(FIGMA_PREVIEW_PATH_RE)).toBeNull();
    });

    test("rejects path traversal in node id segment", () => {
      expect(
        `/projects/${PROJECT}/figma-files/${FILE}/frames/..%2Fetc%2Fpasswd/preview`.match(FIGMA_PREVIEW_PATH_RE),
      ).toBeNull();
      expect(
        `/projects/${PROJECT}/figma-files/${FILE}/frames/../../etc/preview`.match(FIGMA_PREVIEW_PATH_RE),
      ).toBeNull();
    });
  });
});

describe("parsePreviewQueryParams", () => {
  test("returns nulls when both params omitted (autoresolve from disk)", () => {
    expect(parsePreviewQueryParams(null, null)).toEqual({ format: null, scale: null });
  });

  test("accepts the four supported formats", () => {
    for (const fmt of ["png", "svg", "jpg", "pdf"] as const) {
      expect(parsePreviewQueryParams(fmt, null)).toEqual({ format: fmt, scale: null });
    }
  });

  test("rejects an unsupported format", () => {
    expect(() => parsePreviewQueryParams("webp", null)).toThrow("format must be png|svg|jpg|pdf");
  });

  test("accepts integer scales 1..4", () => {
    expect(parsePreviewQueryParams(null, "1")).toEqual({ format: null, scale: 1 });
    expect(parsePreviewQueryParams(null, "4")).toEqual({ format: null, scale: 4 });
  });

  test("rejects out-of-range or non-numeric scales", () => {
    expect(() => parsePreviewQueryParams(null, "0")).toThrow("scale must be 1|2|3|4");
    expect(() => parsePreviewQueryParams(null, "5")).toThrow("scale must be 1|2|3|4");
    expect(() => parsePreviewQueryParams(null, "2.5")).toThrow("scale must be 1|2|3|4");
    expect(() => parsePreviewQueryParams(null, "abc")).toThrow("scale must be 1|2|3|4");
  });

  test("validates both fields independently", () => {
    expect(parsePreviewQueryParams("png", "2")).toEqual({ format: "png", scale: 2 });
    expect(() => parsePreviewQueryParams("webp", "2")).toThrow("format must be");
    expect(() => parsePreviewQueryParams("png", "9")).toThrow("scale must be");
  });
});

describe("figma routes for a cross-team collaborator", () => {
  test("refresh looks up the Figma tool install on the project's team, not the caller's", async () => {
    const projectTeamId = "11111111-1111-4111-8111-111111111111";
    const bindingParams: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        // First: the credential lookup also reads the project (whose creator's group may withhold team keys).
        if (sql.includes("FROM mcp_bindings")) {
          bindingParams.push(params);
          return { rows: [] };
        }
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: PROJECT,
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
        if (sql.includes("FROM project_files")) return { rows: [{ metadata: { file_key: "abc" }, deleted_at: null }] };
        return { rows: [] };
      },
    };
    const routes = createFigmaRoutes(pool as never);

    const res = await routes.refreshFigmaFile(
      new Request(`http://localhost/projects/${PROJECT}/figma-files/${FILE}/refresh`, { method: "POST" }),
      {
        userId: "collab-1",
        email: "talent@example.com",
        name: "Talent",
        userRole: "user",
        sessionToken: "token",
        teamId: "22222222-2222-4222-8222-222222222222",
        teamName: "Talent team",
        teamRole: "owner",
      },
    );

    expect(res.status).toBe(503);
    expect(bindingParams[0]?.[0]).toBe(projectTeamId);
  });
});
