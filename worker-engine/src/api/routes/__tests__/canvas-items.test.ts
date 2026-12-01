/**
 * Canvas items routes — pure validation tests (T2.5).
 *
 * Full HTTP + DB integration covered by the server-wiring suite alongside
 * projects/folders/files factories.
 */

import { describe, expect, test } from "bun:test";
import {
  createCanvasItemsRoutes,
  validateFiniteNumber,
  validateKind,
  validatePositiveNumber,
} from "../canvas-items.ts";

describe("validateKind", () => {
  test("accepts the three polymorphic kinds", () => {
    expect(validateKind("file")).toBe("file");
    expect(validateKind("folder")).toBe("folder");
    expect(validateKind("task_artifact")).toBe("task_artifact");
  });

  test("rejects unknown kinds", () => {
    expect(() => validateKind("comment")).toThrow(/item_kind/);
    expect(() => validateKind("")).toThrow(/item_kind/);
    expect(() => validateKind(42)).toThrow(/item_kind/);
    expect(() => validateKind(null)).toThrow(/item_kind/);
  });
});

describe("validateFiniteNumber", () => {
  test("accepts numbers + numeric strings", () => {
    expect(validateFiniteNumber(0, "x")).toBe(0);
    expect(validateFiniteNumber(-12.5, "x")).toBe(-12.5);
    expect(validateFiniteNumber("42", "x")).toBe(42);
  });

  test("rejects NaN/Infinity/garbage", () => {
    expect(() => validateFiniteNumber(Number.NaN, "x")).toThrow(/finite/);
    expect(() => validateFiniteNumber(Number.POSITIVE_INFINITY, "x")).toThrow(/finite/);
    expect(() => validateFiniteNumber("not-a-number", "x")).toThrow(/finite/);
    expect(() => validateFiniteNumber(undefined, "x")).toThrow(/finite/);
  });
});

describe("validatePositiveNumber", () => {
  test("accepts positive numbers", () => {
    expect(validatePositiveNumber(1, "w")).toBe(1);
    expect(validatePositiveNumber(0.001, "w")).toBe(0.001);
  });

  test("rejects zero + negatives", () => {
    expect(() => validatePositiveNumber(0, "w")).toThrow(/> 0/);
    expect(() => validatePositiveNumber(-1, "w")).toThrow(/> 0/);
  });
});

describe("canvas item routes for a cross-team collaborator", () => {
  test("unpin resolves the item's project without the caller's team and deletes it", async () => {
    const itemId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const resolverParams: unknown[][] = [];
    const deletes: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT ci.project_id")) {
          resolverParams.push(params);
          return { rows: [{ project_id: projectId }] };
        }
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: "client-team",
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
        if (sql.includes("SELECT item_kind")) return { rows: [{ item_kind: "folder" }] };
        if (sql.startsWith("DELETE FROM project_canvas_items")) {
          deletes.push(params);
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const routes = createCanvasItemsRoutes(pool as never);

    const res = await routes.unpinItem(new Request(`http://localhost/canvas/items/${itemId}`, { method: "DELETE" }), {
      userId: "collab-1",
      email: "talent@example.com",
      name: "Talent",
      userRole: "user",
      sessionToken: "token",
      teamId: "talent-team",
      teamName: "Talent team",
      teamRole: "owner",
    });

    expect(res.status).toBe(204);
    expect(resolverParams).toEqual([[itemId]]);
    expect(deletes).toEqual([[itemId, projectId]]);
  });
});
