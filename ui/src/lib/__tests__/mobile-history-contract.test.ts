import { describe, expect, test } from "bun:test";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC_ROOT = resolve(import.meta.dir, "../..");
const UI_ROOT = resolve(import.meta.dir, "../../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [];
    if (stat.isDirectory()) return entry === "node_modules" || entry === "__tests__" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry) ? [path] : [];
  });
}

/** Every `callee(...)` in `source`, as the raw text between its outer parens. */
function callArguments(source: string, callee: string): string[] {
  const calls: string[] = [];
  let cursor = source.indexOf(`${callee}(`);
  while (cursor !== -1) {
    let depth = 0;
    let index = cursor + callee.length;
    const start = index + 1;
    do {
      if (source[index] === "(") depth += 1;
      if (source[index] === ")") depth -= 1;
      index += 1;
    } while (depth > 0 && index < source.length);
    calls.push(source.slice(start, index - 1));
    cursor = source.indexOf(`${callee}(`, index);
  }
  return calls;
}

const SOURCES = sourceFiles(SRC_ROOT).map((path) => ({
  path: relative(UI_ROOT, path),
  text: readFileSync(path, "utf8"),
}));

/**
 * §105: the chat and its right panel disagreed about history. Opening the panel
 * pushed an entry, closing it pushed another, and the chat's back arrow — a
 * real `navigate(-1)` — faithfully restored `?view=preview` and re-opened the
 * panel it had just left. The user was trapped between chat and panel.
 *
 * The rule that fixes it is `mobileHistoryNavOptions`, which `ProjectCanvasPage`
 * already keeps inline for its mobile tabs. These tests exist so a route write
 * cannot quietly reappear outside it — that divergence is what caused the bug.
 */
describe("mobile history contract", () => {
  test("panel transitions go through the bound writer, never the raw one", () => {
    // The raw writer is for two things only: URL normalisers, which restate
    // what the page already shows and replace on every viewport, and selection
    // inside an already-open panel. A chat <-> panel transition reaching it
    // would push on a phone and reopen the trap.
    const raw = SOURCES.flatMap(({ path, text }) =>
      callArguments(text, "updateRouteState").map((call) => ({ path, call: call.trim() })),
    ).filter(({ call }) => !call.includes("{ replace: true }") && !call.includes("mobileHistoryNavOptions("));
    // The one intra-panel write: picking a shot or asset inside Video Studio,
    // already in video mode. Its history behaviour is unchanged by §105.
    // It lives with the Video Studio route view, not with the chat page.
    expect(raw.map(({ path }) => path)).toEqual(["src/pages/agent-video-view.tsx"]);
    expect(raw[0]?.call).toContain('mode: "video"');
  });

  test("the bound writer is the only place the rule is spelled out", () => {
    const users = SOURCES.filter(
      ({ path, text }) => path !== "src/lib/mobile-history.ts" && text.includes("mobileHistoryNavOptions("),
    ).map(({ path }) => path);
    // The chat page's view routing owns the writer (`useChatViewRouting`).
    expect(users).toEqual(["src/pages/use-chat-view-routing.ts"]);
  });

  test("a chat route pushed from the chat page names an explicit target", () => {
    // A panel transition shaped as `navigate("/tasks/...")` would bypass the
    // writer entirely and push on a phone. Travel to another chat, or to a file
    // owned by another session, is real travel and still pushes — it names its
    // target `openTaskId`. Opening a file of the chat and session already on
    // screen has to reach the panel writer instead.
    const page = SOURCES.find(({ path }) => path === "src/pages/AgentV2Page.tsx");
    if (!page) throw new Error("AgentV2Page not found");
    const untargeted = callArguments(page.text, "navigate").filter(
      (call) => call.includes("/tasks/") && !call.includes("openTaskId"),
    );
    expect(untargeted).toEqual([]);
    expect(page.text).toContain("openTaskId === taskId && openSessionId === sessionId");
  });

  test("no popstate listener competes with the router", () => {
    // Router -> URL -> routeState.mode -> setMode is the only owner of back.
    // A popstate listener would be a second, disagreeing authority.
    const offenders = SOURCES.filter(({ text }) => /addEventListener\(\s*"popstate"/.test(text)).map(
      ({ path }) => path,
    );
    expect(offenders).toEqual([]);
  });
});
