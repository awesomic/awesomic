import { describe, expect, test } from "bun:test";
import {
  BROWSER_AGENT_ACTIVE_WINDOW_MS,
  BROWSER_FILE_CHOOSER_MAX_BYTES,
  BROWSER_STREAM_CLOSE,
} from "@/shared/browser-contract.ts";
import { CdpClient, type CdpMessage, CdpRouter } from "../cdp.ts";
import { HostError } from "../errors.ts";
import { UserBrowser } from "../user-browser.ts";
import type { BrowserUserIo } from "../user-files.ts";
import { browserUserFor } from "../users.ts";
import type { HostCookie, StartBody } from "../wire.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";

/** A Chrome that answers the host's CDP calls and records them. */
function fakeChrome() {
  const sent: CdpMessage[] = [];
  /** Cookies Chrome holds, keyed by name + domain (enough for these tests). */
  const jar = new Map<string, Record<string, unknown>>();
  /** What `Target.getTargetInfo` reports for every tab. */
  const info = { url: "https://example.com/", title: "Example" };
  let targets = 0;
  /** When set, mouseMoved replies wait here until a test releases them. */
  const heldMoveReplies: Array<() => void> = [];
  const hold = { moves: false };
  let router: CdpRouter;
  const emit = (message: CdpMessage) => queueMicrotask(() => router.receive(JSON.stringify(message)));
  const reply = (message: CdpMessage, result: Record<string, unknown> = {}) =>
    emit({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
  router = new CdpRouter((raw) => {
    const message = JSON.parse(raw) as CdpMessage;
    sent.push(message);
    const params = message.params ?? {};
    if (hold.moves && params.type === "mouseMoved") {
      heldMoveReplies.push(() => reply(message, {}));
      return;
    }
    switch (message.method) {
      case "Target.getTargets":
        return reply(message, { targetInfos: [] });
      case "Storage.setCookies":
        for (const set of params.cookies as Array<Record<string, unknown>>) {
          const domain = String(set.domain ?? new URL(String(set.url)).hostname);
          jar.set(`${String(set.name)}@${domain}`, { ...set, domain, path: set.path ?? "/" });
        }
        return reply(message, {});
      case "Storage.getCookies":
        return reply(message, { cookies: [...jar.values()] });
      case "Target.createTarget": {
        targets += 1;
        const targetId = `T${targets}`;
        reply(message, { targetId });
        return emit({ method: "Target.targetCreated", params: { targetInfo: { type: "page", targetId } } });
      }
      case "Target.attachToTarget": {
        const sessionId = `S-${String(params.targetId)}`;
        emit({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: { targetId: params.targetId } } });
        return queueMicrotask(() => reply(message, { sessionId }));
      }
      case "Target.getTargetInfo":
        return reply(message, { targetInfo: { ...info } });
      case "Page.enable":
        reply(message, {});
        return emit({ method: "Page.loadEventFired", params: {}, sessionId: message.sessionId });
      case "Page.navigate": {
        const url = String(params.url);
        // Hosts named `blocked.*` or `typo.*` do not resolve: Chrome commits its error page.
        if (/^https?:\/\/(?:blocked|typo)\./.test(url)) {
          reply(message, { errorText: "net::ERR_NAME_NOT_RESOLVED" });
          emit({
            method: "Page.frameNavigated",
            params: { frame: { id: "F", url: "chrome-error://chromewebdata/", unreachableUrl: url } },
            sessionId: message.sessionId,
          });
          return emit({ method: "Page.loadEventFired", params: {}, sessionId: message.sessionId });
        }
        reply(message, {});
        return emit({ method: "Page.loadEventFired", params: {}, sessionId: message.sessionId });
      }
      default:
        return reply(message, {});
    }
  });
  return { router, sent, emit, jar, info, hold, heldMoveReplies };
}

async function runningBrowser(start: Partial<StartBody> = {}) {
  const chrome = fakeChrome();
  let nowMs = 1_800_000_000_000;
  const browser = new UserBrowser(PROJECT, USER, browserUserFor(PROJECT, USER), 99, "ws://cdp", () => nowMs);
  const runs: Array<{ argv: string[]; stdin?: Uint8Array }> = [];
  const scheduled: Array<{ ms: number; fn: () => void }> = [];
  const io: BrowserUserIo = {
    runAsUser: async (argv, stdin) => {
      runs.push({ argv, ...(stdin ? { stdin } : {}) });
      return 0;
    },
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
  };
  browser.userIo = io;
  await browser.connect(new CdpClient(chrome.router), {
    state: null,
    shared_logins: [],
    locale: "en-US",
    timezone: "UTC",
    resolver_rules: [],
    viewport: { width: 1280, height: 800 },
    ...start,
  });
  browser.status = "running";
  const viewer = { sendBinary: () => {}, sendText: () => {}, bufferedAmount: () => 0, close: () => {} };
  return {
    browser,
    chrome,
    runs,
    scheduled,
    viewer,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const methods = (sent: CdpMessage[], method: string) => sent.filter((message) => message.method === method);

describe("agent navigate", () => {
  test("open with a tab navigates that tab instead of opening another", async () => {
    const { browser, chrome } = await runningBrowser();
    const opened = await browser.agentOp("open", null, { url: "https://example.com/" });
    const tabId = opened.tab?.tab_id ?? "";
    expect(methods(chrome.sent, "Target.createTarget")).toHaveLength(1);
    const navigated = await browser.agentOp("open", tabId, { url: "https://example.org/next" });
    expect(navigated.tab?.tab_id).toBe(tabId);
    expect(methods(chrome.sent, "Target.createTarget")).toHaveLength(1);
    expect(methods(chrome.sent, "Page.navigate").map((m) => m.params?.url)).toEqual(["https://example.org/next"]);
  });

  test("back, forward and reload are host history operations on the tab", async () => {
    const { browser, chrome } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const reload = browser.agentOp("reload", tabId, {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(methods(chrome.sent, "Page.reload")).toHaveLength(1);
    chrome.emit({ method: "Page.loadEventFired", params: {}, sessionId: "S-T1" });
    expect((await reload).tab?.tab_id).toBe(tabId);
  });
});

describe("navigation events", () => {
  test("a new page is announced without the old page's title, then again with its own", async () => {
    const { browser, chrome } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const texts: string[] = [];
    browser.attachViewer(tabId, {
      sendBinary: () => {},
      sendText: (t: string) => texts.push(t),
      bufferedAmount: () => 0,
      close: () => {},
    });
    chrome.emit({
      method: "Page.frameNavigated",
      params: { frame: { id: "T1", url: "https://example.org/next" } },
      sessionId: "S-T1",
    });
    chrome.emit({
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "T1", type: "page", url: "https://example.org/next", title: "Next page" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const navigated = texts.map((t) => JSON.parse(t)).filter((m) => m.type === "navigated");
    expect(navigated.map((m) => [m.url, m.title])).toEqual([
      ["https://example.org/next", ""],
      ["https://example.org/next", "Next page"],
    ]);
  });
});

describe("agent activity", () => {
  test("a tab reports the agent's last action for 20 s, then not at all", async () => {
    const { browser, advance } = await runningBrowser();
    const opened = await browser.agentOp("open", null, { url: "https://example.com/" });
    expect(opened.tab?.agent_active_at).not.toBeNull();
    advance(BROWSER_AGENT_ACTIVE_WINDOW_MS - 1);
    expect(browser.listTabs()[0]?.agent_active_at).not.toBeNull();
    advance(1);
    expect(browser.listTabs()[0]?.agent_active_at).toBeNull();
  });
});

describe("user control", () => {
  test("take_over and real input hold the agent off; hover does not; give_back clears it", async () => {
    const { browser, viewer } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const attached = browser.attachViewer(tabId, viewer);
    const say = (message: object) => browser.viewerMessage(tabId, attached, JSON.stringify(message));

    await say({ type: "mouse", event: "move", x: 1, y: 1, button: "none", clicks: 0, modifiers: 0 });
    // Past the control check: this fake has no agent-browser, so the snapshot itself is what fails.
    await expect(browser.agentOp("snapshot", tabId, {})).rejects.toMatchObject({ code: "browser_not_started" });

    await say({ type: "take_over" });
    expect(browser.listTabs()[0]?.user_control_until).not.toBeNull();
    await expect(browser.agentOp("screenshot", tabId, {})).rejects.toMatchObject({ code: "browser_user_in_control" });

    await say({ type: "give_back" });
    expect(browser.listTabs()[0]?.user_control_until).toBeNull();

    await say({ type: "wheel", x: 1, y: 1, dx: 0, dy: 10, modifiers: 0 });
    await expect(browser.agentOp("screenshot", tabId, {})).rejects.toMatchObject({ code: "browser_user_in_control" });
  });
});

describe("pointer move coalescing", () => {
  /** Holds every mouseMoved reply until released, so a move stays in flight. */
  async function heldMoves() {
    const harness = await runningBrowser();
    const tabId = (await harness.browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const attached = harness.browser.attachViewer(tabId, harness.viewer);
    const say = (message: object) => harness.browser.viewerMessage(tabId, attached, JSON.stringify(message));
    harness.chrome.hold.moves = true;
    const pending = harness.chrome.heldMoveReplies;
    const mouse = (event: string, x: number) =>
      say({ type: "mouse", event, x, y: 1, button: event === "move" ? "none" : "left", clicks: 1, modifiers: 0 });
    const dispatched = () =>
      methods(harness.chrome.sent, "Input.dispatchMouseEvent").map(
        (m) => `${String(m.params?.type)}@${String(m.params?.x)}`,
      );
    return { mouse, pending, dispatched };
  }

  test("10 moves during one in-flight dispatch reach Chrome as at most 2, ending at the latest point", async () => {
    const { mouse, pending, dispatched } = await heldMoves();
    for (let x = 1; x <= 10; x += 1) await mouse("move", x);
    expect(dispatched()).toEqual(["mouseMoved@1"]);
    pending.shift()?.();
    await Bun.sleep(0);
    expect(dispatched()).toEqual(["mouseMoved@1", "mouseMoved@10"]);
  });

  test("a held move is flushed before a later discrete event, never after it", async () => {
    const { mouse, pending, dispatched } = await heldMoves();
    await mouse("move", 1);
    await mouse("move", 2);
    await mouse("down", 3);
    pending.shift()?.();
    await Bun.sleep(0);
    expect(dispatched()).toEqual(["mouseMoved@1", "mouseMoved@2", "mousePressed@3"]);
  });
});

describe("user control announcements", () => {
  test("a hold that keeps growing is re-announced every few seconds, not on every input", async () => {
    const { browser, advance } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const texts: string[] = [];
    const attached = browser.attachViewer(tabId, {
      sendBinary: () => {},
      sendText: (t: string) => texts.push(t),
      bufferedAmount: () => 0,
      close: () => {},
    });
    const wheel = () =>
      browser.viewerMessage(
        tabId,
        attached,
        JSON.stringify({ type: "wheel", x: 1, y: 1, dx: 0, dy: 10, modifiers: 0 }),
      );
    const holds = () =>
      texts
        .map((t) => JSON.parse(t))
        .filter((m) => m.type === "tab" && m.tab.user_control_until)
        .map((m) => m.tab.user_control_until);
    await wheel();
    expect(holds()).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      advance(1_000);
      await wheel();
    }
    expect(holds()).toHaveLength(1);
    advance(1_000);
    await wheel();
    expect(holds()).toHaveLength(2);
  });
});

describe("file chooser", () => {
  async function withChooser(multiple: boolean) {
    const harness = await runningBrowser();
    const tabId = (await harness.browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const attached = harness.browser.attachViewer(tabId, harness.viewer);
    harness.chrome.emit({
      method: "Page.fileChooserOpened",
      params: { frameId: "T1", mode: multiple ? "selectMultiple" : "selectSingle", backendNodeId: 42 },
      sessionId: "S-T1",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const answer = (files: object[]) =>
      harness.browser.viewerMessage(tabId, attached, JSON.stringify({ type: "file_chooser_answer", files }));
    return { ...harness, answer };
  }

  test("picked files are written as the browser user and handed to the chooser, then removed after 10 min", async () => {
    const { chrome, runs, scheduled, answer } = await withChooser(true);
    await answer([
      { name: "../../etc/report.pdf", mime: "application/pdf", data_base64: Buffer.from("pdf").toString("base64") },
      { name: "b.txt", mime: "text/plain", data_base64: Buffer.from("hi").toString("base64") },
    ]);
    const set = methods(chrome.sent, "DOM.setFileInputFiles")[0];
    expect(set?.params?.backendNodeId).toBe(42);
    const files = set?.params?.files as string[];
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^\/tmp\/awesomic-browser\/b-[0-9a-f]{7}\/tmp\/uploads\/[0-9a-f-]{36}\/0\/report\.pdf$/);
    expect(runs[0]?.argv.slice(0, 3)).toEqual([
      "/bin/sh",
      "-c",
      'umask 077 && set -C && mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
    ]);
    expect(new TextDecoder().decode(runs[0]?.stdin)).toBe("pdf");
    expect(scheduled.map((s) => s.ms)).toEqual([10 * 60_000]);
    scheduled[0]?.fn();
    expect(runs.at(-1)?.argv.slice(0, 3)).toEqual(["/bin/rm", "-rf", "--"]);
  });

  test("an empty answer cancels; files over the size cap or too many for one field are refused", async () => {
    const single = await withChooser(false);
    await single.answer([
      { name: "a", mime: "", data_base64: "YQ==" },
      { name: "b", mime: "", data_base64: "Yg==" },
    ]);
    expect(methods(single.chrome.sent, "DOM.setFileInputFiles")).toEqual([]);

    const empty = await withChooser(true);
    await empty.answer([]);
    expect(methods(empty.chrome.sent, "DOM.setFileInputFiles")).toEqual([]);
    expect(empty.runs).toEqual([]);

    const big = await withChooser(true);
    const huge = Buffer.alloc(BROWSER_FILE_CHOOSER_MAX_BYTES + 1).toString("base64");
    await big.answer([{ name: "big.bin", mime: "", data_base64: huge }]);
    expect(methods(big.chrome.sent, "DOM.setFileInputFiles")).toEqual([]);
    expect(big.runs).toEqual([]);
  });
});

describe("shared logins", () => {
  const c = (name: string, value: string, domain: string): HostCookie => ({
    name,
    value,
    domain,
    path: "/",
    httpOnly: true,
    secure: true,
  });

  test("at start a shared login wins on its site; it is never exported or captured as the person's own", async () => {
    const {
      browser,
      chrome: { jar },
    } = await runningBrowser({
      state: {
        cookies: [c("sid", "own-gh", ".example.com"), c("sid", "own-x", ".x.test")],
        local_storage: [],
        tabs: [],
      },
      shared_logins: [{ site: "example.com", cookies: [c("sid", "ann-gh", ".example.com")], shared: true }],
    });
    expect(jar.get("sid@.example.com")?.value).toBe("ann-gh");
    expect(jar.get("sid@.x.test")?.value).toBe("own-x");
    const state = await browser.exportState();
    expect(state.cookies.map((cookie) => `${cookie.domain}=${cookie.value}`)).toEqual([".x.test=own-x"]);
    const tab = await browser.openTab("https://example.com/");
    const captured = await browser.captureSiteCookies(tab.tab_id, "example.com");
    expect(captured.cookies).toEqual([]);
  });

  test("a login shared while the browser runs is set over the person's cookies on its site only, and tagged", async () => {
    const {
      browser,
      chrome: { jar },
    } = await runningBrowser({
      state: {
        cookies: [c("sid", "own-gh", ".github.com"), c("sid", "own-x", ".x.test")],
        local_storage: [],
        tabs: [],
      },
    });
    await browser.addSharedLogins([
      { site: "github.com", cookies: [c("sid", "ann-gh", ".github.com"), c("sid", "ann-x", ".x.test")], shared: true },
    ]);
    expect(jar.get("sid@.github.com")?.value).toBe("ann-gh");
    expect(jar.get("sid@.x.test")?.value).toBe("own-x");
    const state = await browser.exportState();
    expect(state.cookies.map((cookie) => cookie.value)).toEqual(["own-x"]);
  });
});

describe("pages that are not the web", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  test("a chrome://, devtools://, extension or file target is closed and never becomes a tab", async () => {
    const { browser, chrome } = await runningBrowser();
    const urls = [
      "chrome://settings/",
      "devtools://devtools/bundled/inspector.html",
      "chrome-extension://abc/page.html",
      "file:///etc/passwd",
      "view-source:https://example.com/",
    ];
    for (const [index, url] of urls.entries()) {
      chrome.emit({
        method: "Target.targetCreated",
        params: { targetInfo: { type: "page", targetId: `X${index}`, url } },
      });
    }
    await settle();
    expect(methods(chrome.sent, "Target.closeTarget").map((m) => m.params?.targetId)).toEqual(
      urls.map((_, i) => `X${i}`),
    );
    expect(methods(chrome.sent, "Target.attachToTarget").some((m) => String(m.params?.targetId).startsWith("X"))).toBe(
      false,
    );
    expect(browser.listTabs()).toEqual([]);
  });

  test("a tab that ends up on a browser page is closed and dropped; web, blank and error pages stay", async () => {
    const { browser, chrome } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    for (const url of ["about:blank", "about:blank#blocked", "chrome-error://chromewebdata/", "https://example.org/"]) {
      chrome.emit({
        method: "Target.targetInfoChanged",
        params: { targetInfo: { type: "page", targetId: "T1", url } },
      });
    }
    await settle();
    expect(methods(chrome.sent, "Target.closeTarget")).toHaveLength(0);
    chrome.emit({
      method: "Page.frameNavigated",
      params: { frame: { id: "T1", url: "chrome://history/" } },
      sessionId: "S-T1",
    });
    await settle();
    expect(methods(chrome.sent, "Target.closeTarget").map((m) => m.params?.targetId)).toEqual(["T1"]);
    expect(browser.listTabs().map((tab) => tab.tab_id)).not.toContain(tabId);
  });
});

function recordingViewer() {
  const texts: string[] = [];
  const closed: number[] = [];
  return {
    texts,
    closed,
    socket: {
      sendBinary: () => {},
      sendText: (text: string) => texts.push(text),
      bufferedAmount: () => 0,
      close: (code: number) => closed.push(code),
    },
  };
}

async function hostErrorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof HostError ? error.code : String(error);
  }
}

describe("addresses the resolver rules keep out", () => {
  const rules = ["MAP blocked.example ~NOTFOUND", "MAP blocked.example. ~NOTFOUND"];

  test("the agent opening one gets browser_address_blocked and no tab opens", async () => {
    const { browser, chrome } = await runningBrowser({ resolver_rules: rules });
    expect(await hostErrorCode(browser.agentOp("open", null, { url: "https://BLOCKED.example./x" }))).toBe(
      "browser_address_blocked",
    );
    expect(methods(chrome.sent, "Target.createTarget")).toHaveLength(0);
    expect(browser.listTabs()).toEqual([]);
  });

  test("a tab sent to one tells its viewers `blocked` and the agent browser_address_blocked", async () => {
    const { browser } = await runningBrowser({ resolver_rules: rules });
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const watching = recordingViewer();
    browser.attachViewer(tabId, watching.socket);
    expect(await hostErrorCode(browser.agentOp("open", tabId, { url: "https://blocked.example/login" }))).toBe(
      "browser_address_blocked",
    );
    expect(watching.texts).toContain(JSON.stringify({ type: "blocked", host: "blocked.example" }));
    // Someone who opens the tab afterwards is told too.
    const late = recordingViewer();
    browser.attachViewer(tabId, late.socket);
    expect(late.texts).toContain(JSON.stringify({ type: "blocked", host: "blocked.example" }));
  });

  test("an address that merely does not resolve stays a navigation failure, with no blocked notice", async () => {
    const { browser } = await runningBrowser({ resolver_rules: rules });
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const watching = recordingViewer();
    browser.attachViewer(tabId, watching.socket);
    expect(await hostErrorCode(browser.agentOp("open", tabId, { url: "https://typo.example/" }))).toBe(
      "browser_navigation_failed",
    );
    expect(watching.texts.some((text) => text.includes('"type":"blocked"'))).toBe(false);
  });
});

describe("viewers when the browser or a tab goes away", () => {
  test("a whole-browser stop closes viewers with hostGone; a closed tab with tabNotFound", async () => {
    const { browser } = await runningBrowser();
    const first = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    const second = (await browser.agentOp("open", null, { url: "https://example.org/" })).tab?.tab_id ?? "";
    const onFirst = recordingViewer();
    const onSecond = recordingViewer();
    browser.attachViewer(first, onFirst.socket);
    browser.attachViewer(second, onSecond.socket);
    await browser.closeTab(first);
    expect(onFirst.closed).toEqual([BROWSER_STREAM_CLOSE.tabNotFound]);
    browser.shutdown();
    expect(onSecond.closed).toEqual([BROWSER_STREAM_CLOSE.hostGone]);
  });
});

describe("agent reads", () => {
  test("read what:url hides credentials the address carries", async () => {
    const { browser, chrome } = await runningBrowser();
    const tabId = (await browser.agentOp("open", null, { url: "https://example.com/" })).tab?.tab_id ?? "";
    chrome.info.url = "https://user:pw@example.com/cb?code=abc123&page=2#access_token=tok";
    const read = await browser.agentOp("read", tabId, { what: "url" });
    expect(read.text).not.toContain("abc123");
    expect(read.text).not.toContain("pw@");
    expect(read.text).not.toContain("tok");
    expect(read.text).toContain("page=2");
    expect(read.text?.startsWith("https://REDACTED@example.com/cb?")).toBe(true);
  });
});
