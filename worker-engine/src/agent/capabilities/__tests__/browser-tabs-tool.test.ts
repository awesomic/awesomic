import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { turnAuthorQueryRows } from "@/__tests__/turn-author-fixture.ts";
import { type BrowserAgentOpResult, BrowserError, type BrowserService } from "@/browser/service-contract.ts";
import { planAgentOp } from "@/browser-host/agent-plan.ts";
import type { PgPool } from "@/db/pool.ts";
import { BROWSER_ERROR_CODES, type BrowserTabWire } from "@/shared/browser-contract.ts";
import {
  BROWSER_TABS_ERROR_TEXT,
  BROWSER_TABS_TEXT_MAX_BYTES,
  type BrowserTabsToolResult,
  browserTabLink,
  capPageText,
  createBrowserTabsMcpServer,
  createBrowserTabsToolHandlers,
} from "../browser-tabs-tool.ts";
import { BROWSER_TABS_TOOL_NAMES, SOMIC_BROWSER_TABS_TOOL_NAMES } from "../browser-tabs-tool-names.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const MESSAGE_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const CREATOR_ID = "55555555-5555-4555-8555-555555555555";
const AUTHOR_ID = "66666666-6666-4666-8666-666666666666";
const TAB_ID = "77777777-7777-4777-8777-777777777777";
const TEAM_ID = "88888888-8888-4888-8888-888888888888";
const NO_PERSON_TEXT =
  "This turn has no person whose browser you can use: scheduled runs don't have one, and someone who can no longer open this project can't lend theirs.";

const TAB: BrowserTabWire = {
  tab_id: TAB_ID,
  url: "https://example.com/",
  title: "Example [Domain]",
  favicon_url: null,
  loading: false,
  can_go_back: false,
  can_go_forward: false,
  agent_active_at: null,
  user_control_until: null,
};

/**
 * Answers the task lookup, the turn-author queries and the project access
 * check; `created_by` is someone else on purpose. `removed` is an author who
 * has since left the project's team.
 */
function fakePool(
  options: { projectId?: string | null; authorId?: string | null; scheduled?: boolean; removed?: boolean } = {},
) {
  return {
    async query(sql: string) {
      const author = turnAuthorQueryRows(sql, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        messageId: MESSAGE_ID,
        authorId: options.authorId === undefined ? AUTHOR_ID : options.authorId,
        teamRole: options.removed ? null : "member",
      });
      if (author) return author;
      if (/FROM tasks t WHERE t.id/.test(sql)) {
        return {
          rows: [
            {
              project_id: options.projectId === undefined ? PROJECT_ID : options.projectId,
              team_id: TEAM_ID,
              created_by: CREATOR_ID,
              scheduled: options.scheduled ?? false,
            },
          ],
        };
      }
      if (/FROM projects\s+WHERE id = \$1 AND status = 'active'/.test(sql)) {
        return { rows: [{ team_id: TEAM_ID, visibility: "team", default_access: "edit", created_by: CREATOR_ID }] };
      }
      if (/FROM project_collaborators/.test(sql)) return { rows: [] };
      if (/AS viewer_scope/.test(sql)) return { rows: [{ viewer_scope: "team" }] };
      if (/AS has_project_team_membership/.test(sql)) {
        return { rows: [{ has_project_team_membership: false, has_task_as_creator: false }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
}

function fakeService(answer: (input: Parameters<BrowserService["agentOp"]>[0]) => BrowserAgentOpResult | Error) {
  const calls: Array<Parameters<BrowserService["agentOp"]>[0]> = [];
  const service = {
    async agentOp(input: Parameters<BrowserService["agentOp"]>[0]) {
      calls.push(input);
      const result = answer(input);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as BrowserService;
  return { service, calls };
}

function handlers(pool: PgPool, service: BrowserService): ReturnType<typeof createBrowserTabsToolHandlers> {
  return createBrowserTabsToolHandlers(
    { pool, service },
    { currentMessageId: MESSAGE_ID },
    {
      id: SESSION_ID,
      task_id: TASK_ID,
    },
  );
}

function body(result: BrowserTabsToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected a text block first");
  return JSON.parse(first.text);
}

describe("browser_tabs tool", () => {
  test("names every tool under the browser_tabs server and mounts them all", () => {
    expect(SOMIC_BROWSER_TABS_TOOL_NAMES).toEqual([
      "mcp__browser_tabs__list_tabs",
      "mcp__browser_tabs__open",
      "mcp__browser_tabs__snapshot",
      "mcp__browser_tabs__act",
      "mcp__browser_tabs__wait",
      "mcp__browser_tabs__read",
      "mcp__browser_tabs__navigate",
      "mcp__browser_tabs__screenshot",
      "mcp__browser_tabs__close_tab",
    ]);
    const server = createBrowserTabsMcpServer(
      { pool: fakePool(), service: fakeService(() => ({ tab: TAB })).service },
      { currentMessageId: MESSAGE_ID },
      { id: SESSION_ID, task_id: TASK_ID },
    );
    expect(server.name).toBe("browser_tabs");
  });

  test("the app has a plain label for every tool", () => {
    const labels = readFileSync(join(import.meta.dir, "../../../../../ui/src/lib/tool-activity.ts"), "utf8");
    for (const name of SOMIC_BROWSER_TABS_TOOL_NAMES) expect(labels).toContain(`"${name}"`);
  });

  test("drives the browser of the turn's author, never the chat's creator", async () => {
    const { service, calls } = fakeService(() => ({ tab: TAB }));
    const result = await handlers(fakePool(), service).open({ url: "https://example.com/" });
    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      { projectId: PROJECT_ID, userId: AUTHOR_ID, op: "open", args: { url: "https://example.com/" } },
    ]);
  });

  test("every result carries the tab link and the untrusted-content flag", async () => {
    const { service } = fakeService((input) =>
      input.op === "tabs" ? { tab: null, tabs: [TAB] } : { tab: TAB, text: '- heading "Example Domain" [ref=e1]' },
    );
    const h = handlers(fakePool(), service);
    const opened = body(await h.open({ url: "https://example.com/" }));
    expect(opened).toMatchObject({ tab_link: `[Example Domain](browser-tab:${TAB_ID})`, page_content_untrusted: true });
    const snap = body(await h.snapshot({ tab_id: TAB_ID }));
    expect(snap).toMatchObject({ tab_link: `[Example Domain](browser-tab:${TAB_ID})`, page_content_untrusted: true });
    expect(snap.snapshot).toContain("Example Domain");
    const listed = body(await h.list());
    expect(listed.page_content_untrusted).toBe(true);
    expect((listed.tabs as Array<{ tab_link: string }>)[0]?.tab_link).toBe(`[Example Domain](browser-tab:${TAB_ID})`);
  });

  test("a scheduled run, an authorless turn or a chat outside a project has no browser", async () => {
    const { service, calls } = fakeService(() => ({ tab: TAB }));
    for (const pool of [fakePool({ scheduled: true }), fakePool({ authorId: null })]) {
      const result = await handlers(pool, service).list();
      expect(result.isError).toBe(true);
      expect(body(result)).toMatchObject({
        error_code: "browser_unavailable",
        error: NO_PERSON_TEXT,
      });
    }
    const outside = body(await handlers(fakePool({ projectId: null }), service).list());
    expect(outside.error_code).toBe("no_project");
    expect(calls).toEqual([]);
  });

  test("a screenshot comes back as an MCP image block after the tab metadata", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const { service } = fakeService(() => ({ tab: TAB, image: jpeg }));
    const result = await handlers(fakePool(), service).screenshot({ tab_id: TAB_ID });
    expect(result.content).toHaveLength(2);
    expect(body(result).tab_link).toBe(`[Example Domain](browser-tab:${TAB_ID})`);
    expect(result.content[1]).toEqual({
      type: "image",
      data: Buffer.from(jpeg).toString("base64"),
      mimeType: "image/jpeg",
    });
  });

  test("maps every typed browser failure to its agent text, keeping the tab link", async () => {
    for (const code of BROWSER_ERROR_CODES) {
      const { service } = fakeService(() => new BrowserError(code, "internal detail"));
      const result = await handlers(fakePool(), service).snapshot({ tab_id: TAB_ID });
      expect(result.isError).toBe(true);
      const parsed = body(result);
      expect(parsed.error_code).toBe(code);
      expect(parsed.error).toBe(BROWSER_TABS_ERROR_TEXT[code]);
      expect(parsed.tab_link).toBe(`[tab](browser-tab:${TAB_ID})`);
      expect(JSON.stringify(parsed)).not.toContain("internal detail");
    }
    const { service } = fakeService(() => new BrowserError("browser_unavailable", "x", { reason: "image_missing" }));
    expect(body(await handlers(fakePool(), service).list()).error).toBe(
      "The browser isn't installed on this project's computer yet.",
    );
    const crash = fakeService(() => new TypeError("socket hang up at 10.0.0.3"));
    const crashed = body(await handlers(fakePool(), crash.service).list());
    expect(crashed.error).not.toContain("10.0.0.3");
  });

  test("the user being in control tells the agent to stop, not retry", () => {
    expect(BROWSER_TABS_ERROR_TEXT.browser_user_in_control).toContain("don't retry");
  });

  test("refuses script and file URLs before calling the browser; maps act and navigate onto host ops", async () => {
    const { service, calls } = fakeService(() => ({ tab: TAB }));
    const h = handlers(fakePool(), service);
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "chrome://settings"]) {
      expect(body(await h.open({ url })).error_code).toBe("browser_url_not_allowed");
      expect(body(await h.navigate({ tab_id: TAB_ID, url })).error_code).toBe("browser_url_not_allowed");
    }
    expect(calls).toEqual([]);

    await h.act({ tab_id: TAB_ID, action: "fill", ref: "@e3", value: "hello" });
    await h.act({ tab_id: TAB_ID, action: "press", key: "Enter" });
    await h.act({ tab_id: TAB_ID, action: "scroll", value: "down" });
    await h.navigate({ tab_id: TAB_ID, url: "https://example.org/" });
    await h.navigate({ tab_id: TAB_ID, action: "back" });
    await h.wait({ tab_id: TAB_ID, text: "Done" });
    await h.read({ tab_id: TAB_ID, what: "title" });
    await h.read({ tab_id: TAB_ID });
    await h.close({ tab_id: TAB_ID });
    expect(calls.map((call) => [call.op, call.tabId, call.args])).toEqual([
      ["fill", TAB_ID, { ref: "@e3", value: "hello" }],
      ["press", TAB_ID, { key: "Enter" }],
      ["scroll", TAB_ID, { direction: "down" }],
      ["open", TAB_ID, { url: "https://example.org/" }],
      ["back", TAB_ID, {}],
      ["wait", TAB_ID, { text: "Done", timeout_s: 10 }],
      ["read", TAB_ID, { what: "title" }],
      ["read", TAB_ID, { what: "text" }],
      ["close", TAB_ID, {}],
    ]);

    expect(body(await h.act({ tab_id: TAB_ID, action: "click" })).error_code).toBe("browser_op_not_allowed");
    expect(body(await h.act({ tab_id: TAB_ID, action: "type", ref: "@e1" })).error_code).toBe("browser_op_not_allowed");
    expect(body(await h.navigate({ tab_id: TAB_ID })).error_code).toBe("browser_op_not_allowed");
    expect(body(await h.wait({ tab_id: TAB_ID })).error_code).toBe("browser_op_not_allowed");
    expect(body(await h.wait({ tab_id: TAB_ID, text: "a", url: "https://x/" })).error_code).toBe(
      "browser_op_not_allowed",
    );
    expect(calls).toHaveLength(9);
  });

  test("every call the tool makes is one the browser host's planner accepts", async () => {
    const { service, calls } = fakeService(() => ({ tab: TAB }));
    const h = handlers(fakePool(), service);
    await h.list();
    await h.open({ url: "https://example.com/" });
    await h.snapshot({ tab_id: TAB_ID, selector: "main" });
    for (const action of ["click", "hover"] as const) await h.act({ tab_id: TAB_ID, action, ref: "@e1" });
    for (const action of ["fill", "type", "select"] as const) {
      await h.act({ tab_id: TAB_ID, action, ref: "@e1", value: "x" });
    }
    await h.act({ tab_id: TAB_ID, action: "scroll", value: "up" });
    await h.act({ tab_id: TAB_ID, action: "scroll", ref: "@e2" });
    await h.act({ tab_id: TAB_ID, action: "press", key: "Enter" });
    await h.wait({ tab_id: TAB_ID, text: "Done" });
    await h.wait({ tab_id: TAB_ID, url: "https://example.com/**" });
    await h.wait({ tab_id: TAB_ID, load: true });
    for (const what of ["text", "url", "title"] as const) await h.read({ tab_id: TAB_ID, what });
    await h.read({ tab_id: TAB_ID, what: "text", ref: "@e4" });
    await h.navigate({ tab_id: TAB_ID, url: "https://example.org/" });
    for (const action of ["back", "forward", "reload"] as const) await h.navigate({ tab_id: TAB_ID, action });
    await h.screenshot({ tab_id: TAB_ID });
    await h.close({ tab_id: TAB_ID });
    expect(calls.length).toBeGreaterThan(20);
    for (const call of calls) expect(() => planAgentOp(call.op, call.args)).not.toThrow();
  });

  test("snapshot text over 24 KB is cut with a note naming selector", async () => {
    const long = "é".repeat(BROWSER_TABS_TEXT_MAX_BYTES);
    const capped = capPageText(long);
    expect(Buffer.byteLength(capped.split("\n[cut")[0] ?? "", "utf8")).toBeLessThanOrEqual(BROWSER_TABS_TEXT_MAX_BYTES);
    expect(capped).toEndWith("[cut at 24 KB — narrow it with selector]");
    expect(capped).not.toContain("�");
    expect(capPageText("short")).toBe("short");
    const { service } = fakeService(() => ({ tab: TAB, text: long }));
    expect(String(body(await handlers(fakePool(), service).snapshot({ tab_id: TAB_ID })).snapshot)).toContain(
      "narrow it with selector",
    );
  });

  test("a tab link title is made safe for markdown and falls back to the host", () => {
    expect(browserTabLink({ tab_id: TAB_ID, title: "a](javascript:x) *b*", url: "https://x.test/" })).toBe(
      `[ajavascript:x b](browser-tab:${TAB_ID})`,
    );
    expect(browserTabLink({ tab_id: TAB_ID, title: "  ", url: "https://news.example.com/a" })).toBe(
      `[news.example.com](browser-tab:${TAB_ID})`,
    );
    expect(browserTabLink({ tab_id: TAB_ID, title: "", url: "about:blank" })).toBe(`[New tab](browser-tab:${TAB_ID})`);
    expect(browserTabLink({ tab_id: TAB_ID, title: "x".repeat(200), url: "" }).length).toBeLessThan(140);
  });

  test("tool names in the constant match the MCP tool keys", () => {
    const handlerKeys = Object.keys(handlers(fakePool(), fakeService(() => ({ tab: TAB })).service));
    expect(Object.keys(BROWSER_TABS_TOOL_NAMES).sort()).toEqual(handlerKeys.sort());
    expect(SOMIC_BROWSER_TABS_TOOL_NAMES).toHaveLength(handlerKeys.length);
  });

  test("an author who can no longer view the project drives no browser there", async () => {
    const { service, calls } = fakeService(() => ({ tab: TAB }));
    const result = await handlers(fakePool({ removed: true }), service).open({ url: "https://example.com/" });
    expect(result.isError).toBe(true);
    expect(body(result)).toEqual({ error_code: "browser_unavailable", error: NO_PERSON_TEXT });
    expect(calls).toEqual([]);
    // The same author while still on the team drives their browser.
    await handlers(fakePool(), service).open({ url: "https://example.com/" });
    expect(calls).toHaveLength(1);
  });

  test("tab URLs reach the agent without the credentials they carry", async () => {
    const secretTab = {
      ...TAB,
      url: "https://app.example.com/callback?code=oauth-code-123&token=tok-456&page=2#access_token=at-789",
    };
    const { service } = fakeService((input) =>
      input.op === "tabs"
        ? { tab: null, tabs: [secretTab] }
        : input.op === "read"
          ? { tab: secretTab, text: `${secretTab.url}\n` }
          : { tab: secretTab },
    );
    const h = handlers(fakePool(), service);
    const results = [
      await h.list(),
      await h.open({ url: "https://example.com/" }),
      await h.read({ tab_id: TAB_ID, what: "url" }),
    ];
    for (const result of results) {
      const text = JSON.stringify(body(result));
      for (const secret of ["oauth-code-123", "tok-456", "at-789"]) expect(text).not.toContain(secret);
      expect(text).toContain("page=2");
    }
    expect(body(results[2] as BrowserTabsToolResult).text).toBe(
      "https://app.example.com/callback?code=REDACTED&token=REDACTED&page=2#REDACTED",
    );
  });

  test("a full computer tells the agent when a browser frees up, never to close a teammate's", () => {
    const text = BROWSER_TABS_ERROR_TEXT.browser_capacity;
    expect(text).toBe(
      "This project's computer is already running the most browsers it can (4). Idle browsers close after 15 minutes — tell the user to try again in a few minutes.",
    );
    expect(text).not.toMatch(/member|close another/i);
  });

  test("a blocked address reaches the agent as its own code, not as a site that is down", async () => {
    const { service } = fakeService(() => new BrowserError("browser_address_blocked", "MAP x ~NOTFOUND"));
    const parsed = body(await handlers(fakePool(), service).open({ url: "https://studio.sites.example/" }));
    expect(parsed.error_code).toBe("browser_address_blocked");
    expect(parsed.error).toContain("It is not down");
  });
});
