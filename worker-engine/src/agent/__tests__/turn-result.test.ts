import { describe, expect, test } from "bun:test";
import { serializeTaskConversationRow } from "@/agent/task-conversation-display.ts";
import { buildTurnResult, readTurnResult, TURN_RESULT_EVENT_TYPE, turnResultToWire } from "@/agent/turn-result.ts";
import { finalWrittenFiles, maybeRecordTurnResult } from "@/agent/turn-result-updater.ts";
import type { TurnResult } from "@/shared/types/turn-result.ts";

const file = (path: string, size = 1_000) => ({ path, mimeType: "", size });

describe("buildTurnResult: one case per kind of thing a turn can make", () => {
  test("a single page site", () => {
    expect(buildTurnResult([file("index.html"), file("styles.css")])).toEqual({
      v: 1,
      kind: "website",
      main: { path: "index.html" },
      files: ["index.html"],
      extraFiles: 0,
    });
  });

  test("a multi-page site opens on the shallowest index and counts its pages", () => {
    const result = buildTurnResult([file("pages/about.html"), file("pages/pricing.html"), file("index.html")]);
    expect(result).toMatchObject({ kind: "website", main: { path: "index.html", count: 3 } });
  });

  test("a deck is slides in order, counted", () => {
    const result = buildTurnResult([
      file("slides/slide-03/index.html"),
      file("slides/slide-01/index.html"),
      file("slides/slide-02/index.html"),
      file("deck-tokens.css"),
    ]);
    expect(result).toMatchObject({
      kind: "slides",
      main: { path: "slides/slide-01/index.html", count: 3 },
      files: ["slides/slide-01/index.html", "slides/slide-02/index.html", "slides/slide-03/index.html"],
    });
  });

  test("one image, several images, and a video", () => {
    expect(buildTurnResult([file("images/logo.png")])).toMatchObject({
      kind: "image",
      main: { path: "images/logo.png" },
    });
    expect(buildTurnResult([file("images/b.png"), file("images/a.png")])).toMatchObject({
      kind: "images",
      main: { path: "images/a.png", count: 2 },
    });
    expect(buildTurnResult([file("videos/promo.mp4")])).toMatchObject({ kind: "video" });
  });

  test("documents and plain downloads", () => {
    expect(buildTurnResult([file("report.md")])).toMatchObject({ kind: "document", main: { path: "report.md" } });
    expect(buildTurnResult([file("brief.pdf")])).toMatchObject({ kind: "document" });
    expect(buildTurnResult([file("export.zip")])).toMatchObject({ kind: "file", main: { path: "export.zip" } });
    expect(buildTurnResult([file("sheet.xlsx")])).toMatchObject({ kind: "file" });
  });

  test("text-only, code-only and scratch-only turns make no card", () => {
    expect(buildTurnResult([])).toBeNull();
    expect(buildTurnResult([file("src/app.ts"), file("package.json")])).toBeNull();
    expect(buildTurnResult([file("design.md"), file("content-strategy.md"), file("somic-artifacts.json")])).toBeNull();
    expect(buildTurnResult([file("node_modules/x/index.html"), file(".awesomic/state.html")])).toBeNull();
  });

  test("a mixed turn shows the site and counts what else it made", () => {
    const result = buildTurnResult([file("index.html"), file("report.pdf"), file("hero.png")]);
    // The hero picture belongs to the site; the report is a separate deliverable.
    expect(result).toMatchObject({ kind: "website", extraFiles: 1 });
  });

  test("a set of more images than the card names still counts them all", () => {
    const paths = Array.from({ length: 12 }, (_, i) => file(`out/img-${String(i).padStart(2, "0")}.png`));
    const result = buildTurnResult(paths);
    expect(result?.kind).toBe("images");
    expect(result?.main.count).toBe(12);
    expect(result?.files).toHaveLength(8);
  });
});

describe("finalWrittenFiles", () => {
  test("a file written and then deleted in the same turn is not a result", () => {
    const rows = [
      { content: { path: "a.html", size: 10, mimeType: "text/html", deletedAt: null } },
      { content: { path: "a.html", size: 0, mimeType: "text/html", deletedAt: "2026-01-01T00:00:00Z" } },
      { content: JSON.stringify({ path: "b.png", size: 5, mimeType: "image/png", deletedAt: null }) },
      { content: { size: 1 } },
    ];
    expect(finalWrittenFiles(rows).map((f) => f.path)).toEqual(["b.png"]);
  });
});

describe("turnResultToWire", () => {
  test("renames the one camelCase field and keeps the rest", () => {
    const wire = turnResultToWire({
      v: 1,
      kind: "images",
      main: { path: "a.png", count: 2 },
      files: ["a.png", "b.png"],
      extraFiles: 1,
      next: [{ text: "Resize", kind: "keep_going" }],
    });
    expect(wire).toEqual({
      v: 1,
      kind: "images",
      main: { path: "a.png", count: 2 },
      files: ["a.png", "b.png"],
      extra_files: 1,
      next: [{ text: "Resize", kind: "keep_going" }],
    });
  });
});

describe("readTurnResult", () => {
  const stored: TurnResult = {
    v: 1,
    kind: "website",
    main: { path: "index.html" },
    files: ["index.html"],
    extraFiles: 0,
  };

  test("reads a valid result and nothing else", () => {
    expect(readTurnResult({ result: stored })).toEqual(stored);
    expect(readTurnResult({})).toBeNull();
    expect(readTurnResult(null)).toBeNull();
  });

  test("rejects an unknown version, an unknown kind, an escaping path and bad counts", () => {
    expect(readTurnResult({ result: { ...stored, v: 2 } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, kind: "hologram" } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, main: { path: "../secret.html" } } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, main: { path: "/etc/passwd" } } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, main: { path: "a.html", count: 1 } } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, files: Array.from({ length: 9 }, () => "a.png") } })).toBeNull();
    expect(readTurnResult({ result: { ...stored, extraFiles: -1 } })).toBeNull();
  });
});

describe("maybeRecordTurnResult", () => {
  const settledRow = {
    turn_seq: "5",
    reply_id: "reply-1",
    reply_content: { type: "message", role: "assistant", text: "Done" },
    reply_role: "assistant",
    reply_type: "message",
    reply_subagent_id: null,
  };

  function deps(options: { writes: unknown[]; settled?: unknown[]; updateRows?: unknown[] }) {
    const calls: string[] = [];
    const published: unknown[] = [];
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("agent_turn_settlements")) return { rows: options.settled ?? [settledRow] };
        if (sql.includes("'file_write'")) {
          calls.push("writes");
          return { rows: options.writes.map((content) => ({ content })) };
        }
        calls.push("update");
        return { rows: options.updateRows ?? [{ id: "reply-1" }] };
      },
    };
    const bus = { publishSide: (_sessionId: string, event: unknown) => void published.push(event) };
    return { deps: { pool, bus } as never, calls, published };
  }

  test("stores the result and tells the open chat", async () => {
    const {
      deps: d,
      calls,
      published,
    } = deps({
      writes: [{ path: "index.html", size: 10, mimeType: "text/html", deletedAt: null }],
    });
    const result = await maybeRecordTurnResult(d, { sessionId: "s1", terminalStatus: "idle" });
    expect(result?.result.kind).toBe("website");
    expect(result?.messageId).toBe("reply-1");
    expect(calls).toEqual(["writes", "update"]);
    expect(published).toEqual([
      {
        type: TURN_RESULT_EVENT_TYPE,
        payload: { message_id: "reply-1", result: turnResultToWire(result?.result as TurnResult) },
      },
    ]);
  });

  test("reads the chat's own file writes and shared-folder sub-agent writes, never an isolated copy's", async () => {
    const seen: string[] = [];
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("agent_turn_settlements")) return { rows: [settledRow] };
        if (sql.includes("'file_write'")) {
          seen.push(sql);
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const bus = { publishSide: () => undefined };
    await maybeRecordTurnResult({ pool, bus } as never, { sessionId: "s1", terminalStatus: "idle" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("subagent_id IS NULL OR content ->> 'isolatedWorkspace' IS DISTINCT FROM 'true'");
  });

  test("a turn that wrote nothing viewable stores and publishes nothing", async () => {
    const {
      deps: d,
      calls,
      published,
    } = deps({ writes: [{ path: "src/a.ts", size: 1, mimeType: "", deletedAt: null }] });
    expect(await maybeRecordTurnResult(d, { sessionId: "s1", terminalStatus: "idle" })).toBeNull();
    expect(calls).toEqual(["writes"]);
    expect(published).toEqual([]);
  });

  test("a turn that ended on a question, an error or a stop makes no card", async () => {
    for (const terminalStatus of ["awaiting_user", "error", "interrupted"] as const) {
      const { deps: d, calls } = deps({ writes: [{ path: "index.html", size: 1, mimeType: "", deletedAt: null }] });
      expect(await maybeRecordTurnResult(d, { sessionId: "s1", terminalStatus })).toBeNull();
      expect(calls).toEqual([]);
    }
  });

  test("looks for this turn's own settlement first, then falls back to the newest", async () => {
    const asked: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("agent_turn_settlements")) {
          asked.push(params);
          // Nothing is keyed by the id the job carried (a server-owned continuation), so the newest one answers.
          return { rows: params[1] ? [] : [settledRow] };
        }
        if (sql.includes("'file_write'")) {
          return { rows: [{ content: { path: "index.html", size: 1, mimeType: "", deletedAt: null } }] };
        }
        return { rows: [{ id: "reply-1" }] };
      },
    };
    const bus = { publishSide: () => undefined };
    const result = await maybeRecordTurnResult({ pool, bus } as never, {
      sessionId: "s1",
      terminalStatus: "idle",
      turnMessageId: "user-9",
    });
    expect(result?.messageId).toBe("reply-1");
    expect(asked).toEqual([
      ["s1", "user-9"],
      ["s1", null],
    ]);
  });

  test("a turn that wrote no reply (its settlement points at the user row) makes no card", async () => {
    const noReply = { ...settledRow, reply_role: "user" };
    const { deps: d, calls } = deps({
      writes: [{ path: "index.html", size: 1, mimeType: "", deletedAt: null }],
      settled: [noReply],
    });
    expect(await maybeRecordTurnResult(d, { sessionId: "s1", terminalStatus: "idle" })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("a reply that already carries a result is left alone, and a lost race publishes nothing", async () => {
    const done = {
      ...settledRow,
      reply_content: {
        type: "message",
        role: "assistant",
        text: "Done",
        result: { v: 1, kind: "image", main: { path: "a.png" }, files: ["a.png"], extraFiles: 0 },
      },
    };
    const first = deps({ writes: [{ path: "index.html", size: 1, mimeType: "", deletedAt: null }], settled: [done] });
    expect(await maybeRecordTurnResult(first.deps, { sessionId: "s1", terminalStatus: "idle" })).toBeNull();
    expect(first.calls).toEqual([]);

    const raced = deps({ writes: [{ path: "index.html", size: 1, mimeType: "", deletedAt: null }], updateRows: [] });
    expect(await maybeRecordTurnResult(raced.deps, { sessionId: "s1", terminalStatus: "idle" })).toBeNull();
    expect(raced.published).toEqual([]);
  });

  test("a database failure is swallowed", async () => {
    const pool = { query: async () => Promise.reject(new Error("db down")) };
    const bus = { publishSide: () => undefined };
    expect(await maybeRecordTurnResult({ pool, bus } as never, { sessionId: "s1", terminalStatus: "idle" })).toBeNull();
  });
});

describe("display serializer", () => {
  const base = {
    id: "m1",
    sessionId: "sess-1",
    sessionCreatedAt: new Date(),
    epochIndex: 1,
    seq: 2,
    messageType: "message",
    parentId: null,
    subagentId: null,
    createdAt: new Date(),
    pairedToolResultContent: null,
    settlement: null,
  };
  const result: TurnResult = {
    v: 1,
    kind: "slides",
    main: { path: "slides/slide-01/index.html", count: 4 },
    files: ["slides/slide-01/index.html"],
    extraFiles: 0,
  };

  test("exposes the result on an assistant reply only", () => {
    const assistant = serializeTaskConversationRow(
      {
        ...base,
        role: "assistant",
        content: { type: "message", role: "assistant", text: "Deck is ready.", result },
      } as never,
      { includeResult: true },
    );
    expect(assistant).toMatchObject({ type: "message", result: turnResultToWire(result) });
    const user = serializeTaskConversationRow(
      {
        ...base,
        role: "user",
        content: { type: "message", role: "user", text: "hi", result },
      } as never,
      { includeResult: true },
    );
    expect(user && "result" in user).toBe(false);
  });

  test("never sends the result to a reader that did not ask for it", () => {
    const assistant = serializeTaskConversationRow({
      ...base,
      role: "assistant",
      content: { type: "message", role: "assistant", text: "Deck is ready.", result },
    } as never);
    expect(assistant).toMatchObject({ type: "message", text: "Deck is ready." });
    expect(assistant && "result" in assistant).toBe(false);
  });

  test("drops a malformed stored result instead of sending it", () => {
    const assistant = serializeTaskConversationRow(
      {
        ...base,
        role: "assistant",
        content: {
          type: "message",
          role: "assistant",
          text: "Deck is ready.",
          result: { v: 1, kind: "slides", main: { path: "../x" } },
        },
      } as never,
      { includeResult: true },
    );
    expect(assistant && "result" in assistant).toBe(false);
  });
});
