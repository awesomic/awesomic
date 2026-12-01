import { afterEach, describe, expect, mock, test } from "bun:test";
import * as v from "valibot";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { snakeToCamel } from "../case";
import { HomeResponseSchema, homeColumnKey } from "../home";

installStoragePolyfills();

// A fresh copy: a page test may replace this module, and that replacement must not reach here.
const realModuleUrl = `../home.ts?fresh=${Date.now()}-${Math.random()}`;
const { fetchHome } = (await import(realModuleUrl)) as typeof import("../home");

afterEach(() => mock.restore());

describe("fetchHome wire query", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const EMPTY_BOARD = {
    columns: {
      on_hold: { items: [], total: 0, next_cursor: null },
      active: { items: [], total: 0, next_cursor: null },
      done: { items: [], total: 0, next_cursor: null },
    },
  };
  const requestedQuery = async (call: () => Promise<unknown>) => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify(EMPTY_BOARD), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await call();
    return new URL(urls[0] ?? "", "http://test").search;
  };

  test("sends the Agent / Human switch as source, beside a column page", async () => {
    expect(await requestedQuery(() => fetchHome(undefined, undefined, "human"))).toBe("?source=human");
    expect(await requestedQuery(() => fetchHome("done", "MjA", "agent"))).toBe("?column=done&cursor=MjA&source=agent");
  });

  test("leaves source out when no side is chosen, so both halves come back", async () => {
    expect(await requestedQuery(() => fetchHome())).toBe("");
  });
});

describe("Home API boundary", () => {
  test("converts dictionary keys once while preserving column enum values", () => {
    const wire = {
      columns: {
        on_hold: {
          items: [
            {
              id: "human_logo",
              primary_chat_id: "primary-chat",
              chat_count: 3,
              title: "Logo refinement for packaging",
              project_id: "brand-refresh",
              project_name: "Brand refresh",
              source: "human",
              column: "on_hold",
              source_status: "On review",
              attention_reason: "Review Anna's update",
              needs_you: true,
              last_activity_at: "2026-09-09T09:00:00.000Z",
              excerpt: "Anna: shared an update",
              unread: true,
              participants: [{ kind: "talent", id: "anna", name: "Anna K.", avatar_url: null, state: "active" }],
              children: [],
              previous_workspace_url: "https://app.example.com/task/h1?from=studio",
            },
          ],
          total: 1,
          next_cursor: null,
        },
        active: { items: [], total: 0, next_cursor: null },
        done: { items: [], total: 0, next_cursor: null },
      },
    };

    const parsed = v.parse(HomeResponseSchema, snakeToCamel(wire));
    expect(parsed.columns.onHold.items[0]?.column).toBe("on_hold");
    expect(parsed.columns.onHold.items[0]?.projectName).toBe("Brand refresh");
    expect(parsed.columns.onHold.items[0]?.primaryChatId).toBe("primary-chat");
    expect(parsed.columns.onHold.items[0]?.chatCount).toBe(3);
    // The card carries its web-app link, so the board reads no task detail per card.
    expect(parsed.columns.onHold.items[0]?.previousWorkspaceUrl).toBe("https://app.example.com/task/h1?from=studio");
    expect(homeColumnKey("on_hold")).toBe("onHold");
  });

  test("rejects unknown nested participant kinds", () => {
    const converted = snakeToCamel({
      columns: {
        on_hold: {
          items: [
            {
              id: "bad",
              title: "Bad participant",
              project_id: null,
              project_name: null,
              source: "human",
              column: "on_hold",
              source_status: "On review",
              attention_reason: null,
              needs_you: false,
              last_activity_at: "2026-09-09T09:00:00.000Z",
              excerpt: "",
              unread: false,
              participants: [{ kind: "robot", id: "x", name: "X", avatar_url: null, state: "idle" }],
              children: [],
            },
          ],
          total: 1,
          next_cursor: null,
        },
        active: { items: [], total: 0, next_cursor: null },
        done: { items: [], total: 0, next_cursor: null },
      },
    });
    expect(v.safeParse(HomeResponseSchema, converted).success).toBe(false);
  });
});
