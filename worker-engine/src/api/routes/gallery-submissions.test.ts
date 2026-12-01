import { describe, expect, test } from "bun:test";
import { MAX_TREND_MODELS } from "@/gallery-catalog/models.ts";
import {
  createGallerySubmissionHandlers,
  type GallerySubmissionHandlerDeps,
  parseTrendModelsField,
} from "./gallery-submissions.ts";
import { GALLERY_RETURN_TO_REVIEW_SQL } from "./gallery-upload.ts";

const OWNER = { userId: "owner-1", userRole: "user" } as never;
const ITEM_ID = "11111111-1111-4111-8111-111111111111";

function deps(query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>) {
  const screenshots: Array<[string, string, string | null]> = [];
  const runQuery = async (sql: string, values?: unknown[]) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.includes("SELECT id FROM users")) return { rows: [{ id: "owner-1" }] };
    return query(sql, values);
  };
  const handlerDeps: GallerySubmissionHandlerDeps = {
    pool: { query: runQuery, connect: async () => ({ query: runQuery, release: () => {} }) } as never,
    mapItemRow: (row) => row,
    parseJsonBody: (req) => req.json() as Promise<Record<string, unknown>>,
    readBodyField: (obj, snake, camel) => obj[snake] ?? obj[camel],
    hasBodyField: (obj, snake, camel) => Object.hasOwn(obj, snake) || Object.hasOwn(obj, camel),
    onSourceChanged: (itemId, url, runId) => screenshots.push([itemId, url, runId]),
  };
  return { handlerDeps, screenshots };
}

describe("gallery submission owner handlers", () => {
  test("a new project link asks for a fresh screenshot once committed and keeps the author's still", async () => {
    let updateSql = "";
    const { handlerDeps, screenshots } = deps(async (sql, values) => {
      if (sql.includes("FOR UPDATE"))
        return { rows: [{ submitted_url: "https://studio.example.test/tasks/old", category: "emails" }] };
      if (sql.includes("UPDATE gallery_items")) {
        updateSql = sql;
        return { rows: [{ id: values?.at(-2), run_id: "run-2" }] };
      }
      return { rows: [] };
    });
    const response = await createGallerySubmissionHandlers(handlerDeps).handleUpdateMySubmission(
      new Request(`http://localhost/me/submissions/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submittedUrl: "https://studio.example.test/tasks/new" }),
      }),
      OWNER,
      ITEM_ID,
    );
    expect(response.status).toBe(200);
    expect(screenshots).toEqual([[ITEM_ID, "https://studio.example.test/tasks/new", "run-2"]]);
    expect(updateSql).toContain("thumbnail_url LIKE '/trends/' || id::text || '/uploads/%'");
    expect(updateSql).toContain("AND NOT thumbnail_auto_poster THEN thumbnail_url");
  });

  test("an owner never reaches another owner's case", async () => {
    const seen: unknown[][] = [];
    const { handlerDeps, screenshots } = deps(async (_sql, values) => {
      seen.push(values ?? []);
      return { rows: [] };
    });
    const handlers = createGallerySubmissionHandlers(handlerDeps);
    await expect(
      handlers.handleGetMySubmission(new Request("http://localhost/me/submissions/other"), OWNER, "other"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      handlers.handleWithdrawMySubmission(new Request("http://localhost/me/submissions/other"), OWNER, "other"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(seen.every((values) => values.includes("owner-1"))).toBe(true);
    expect(screenshots).toEqual([]);
  });
});

describe("trend models on submissions", () => {
  test("accepts known ids and aliases, stores catalog ids once each", () => {
    expect(
      parseTrendModelsField(["claude", "claude-code", " google/gemini-3.1-flash-image ", "claude-opus-4-8"]),
    ).toEqual(["claude-code", "google/gemini-3.1-flash-image", "claude-opus-4-8[1m]"]);
    expect(parseTrendModelsField([])).toEqual([]);
  });

  test("unknown ids are dropped, not refused, so a retired catalog row never blocks an edit", () => {
    expect(parseTrendModelsField(["claude-code", "gpt-retired", 42, "codex"])).toEqual(["claude-code", "codex"]);
    expect(parseTrendModelsField(["cursor/auto"])).toEqual([]);
  });

  test("a non-list or too many entries is a 400 on the models field", () => {
    for (const bad of ["claude-code", null, { id: "codex" }]) {
      expect(() => parseTrendModelsField(bad)).toThrow(
        expect.objectContaining({ statusCode: 400, fields: expect.objectContaining({ models: expect.any(String) }) }),
      );
    }
    expect(() => parseTrendModelsField(Array.from({ length: MAX_TREND_MODELS + 1 }, () => "codex"))).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
  });

  test("an owner's models edit is stored without sending the trend back to review", async () => {
    let update: { sql: string; values?: unknown[] } | undefined;
    const { handlerDeps } = deps(async (sql, values) => {
      if (sql.includes("FOR UPDATE")) {
        return { rows: [{ submitted_url: "https://x", title: "T", category: "emails", tags: [], metadata: {} }] };
      }
      if (sql.includes("UPDATE gallery_items")) {
        update = { sql, values };
        return { rows: [{ id: ITEM_ID }] };
      }
      return { rows: [] };
    });
    const response = await createGallerySubmissionHandlers(handlerDeps).handleUpdateMySubmission(
      new Request(`http://localhost/me/submissions/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: ["claude", "codex"] }),
      }),
      OWNER,
      ITEM_ID,
    );
    expect(response.status).toBe(200);
    expect(update?.sql).toContain("models = $1::jsonb");
    expect(update?.sql).not.toContain(GALLERY_RETURN_TO_REVIEW_SQL);
    expect(update?.values?.[0]).toBe(JSON.stringify(["claude-code", "codex"]));
  });

  test("an owner's edit carrying a retired model id saves and drops that id", async () => {
    let update: { sql: string; values?: unknown[] } | undefined;
    const { handlerDeps } = deps(async (sql, values) => {
      if (sql.includes("FOR UPDATE")) return { rows: [{ submitted_url: "https://x", title: "T", category: "emails" }] };
      if (sql.includes("UPDATE gallery_items")) {
        update = { sql, values };
        return { rows: [{ id: ITEM_ID }] };
      }
      return { rows: [] };
    });
    const response = await createGallerySubmissionHandlers(handlerDeps).handleUpdateMySubmission(
      new Request(`http://localhost/me/submissions/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: ["retired-model", "codex"] }),
      }),
      OWNER,
      ITEM_ID,
    );
    expect(response.status).toBe(200);
    expect(update?.values?.[0]).toBe(JSON.stringify(["codex"]));
  });
});
