import { describe, expect, test } from "bun:test";
import type { BrowserCookie, BrowserState } from "@/browser/service-contract.ts";
import { BROWSER_STATE_MAX_BYTES, capBrowserState, stateWithoutSite } from "../state-cap.ts";

function cookie(name: string, expires: number, domain = ".example.com"): BrowserCookie {
  return { name, value: "x".repeat(100), domain, path: "/", expires, httpOnly: true, secure: true };
}

const TABS = [{ tab_id: "11111111-1111-4111-8111-111111111111", url: "https://example.com/", title: "Example" }];

describe("browser state size cap", () => {
  test("is 4 MB and leaves a state under it untouched", () => {
    expect(BROWSER_STATE_MAX_BYTES).toBe(4 * 1024 * 1024);
    const state: BrowserState = { cookies: [cookie("a", 10)], local_storage: [], tabs: TABS };
    const capped = capBrowserState(state);
    expect(JSON.parse(capped.json)).toEqual(state);
    expect(capped.dropped).toEqual({ local_storage_origins: 0, cookies: 0 });
  });

  test("drops local storage first, and stops there when that is enough", () => {
    const state: BrowserState = {
      cookies: [cookie("a", 10)],
      local_storage: [{ origin: "https://example.com", items: [["big", "y".repeat(5000)]] }],
      tabs: TABS,
    };
    const capped = capBrowserState(state, 1000);
    expect(capped.dropped).toEqual({ local_storage_origins: 1, cookies: 0 });
    expect(JSON.parse(capped.json)).toEqual({ ...state, local_storage: [] });
  });

  test("then drops cookies soonest-expiring first, session cookies last, and always keeps tabs", () => {
    const cookies = [cookie("session", -1), cookie("late", 3000), cookie("soon", 1000), cookie("mid", 2000)];
    const state: BrowserState = { cookies, local_storage: [], tabs: TABS };
    const full = Buffer.byteLength(JSON.stringify(state));
    // The size of the soonest-expiring cookie and its separator.
    const one = Buffer.byteLength(JSON.stringify(cookies[2])) + 1;
    const capped = capBrowserState(state, full - one);
    expect(Buffer.byteLength(capped.json)).toBeLessThanOrEqual(full - one);
    const kept = JSON.parse(capped.json) as BrowserState;
    expect(kept.cookies.map((c) => c.name)).toEqual(["session", "late", "mid"]);
    expect(kept.tabs).toEqual(TABS);

    const onlySession = Buffer.byteLength(JSON.stringify({ ...state, cookies: [cookies[0]] }));
    const tight = JSON.parse(capBrowserState(state, onlySession).json) as BrowserState;
    expect(tight.cookies.map((c) => c.name)).toEqual(["session"]);
    const none = capBrowserState(state, 10);
    expect((JSON.parse(none.json) as BrowserState).cookies).toEqual([]);
    expect(none.dropped.cookies).toBe(4);
  });
});

describe("stateWithoutSite", () => {
  test("removes the site's cookies and storage on every subdomain, nothing else", () => {
    const state: BrowserState = {
      cookies: [
        cookie("a", 1, ".github.com"),
        cookie("b", 1, "gist.github.com"),
        cookie("c", 1, "notgithub.com"),
        cookie("d", 1, ".gitlab.com"),
      ],
      local_storage: [
        { origin: "https://github.com", items: [] },
        { origin: "https://docs.github.com", items: [] },
        { origin: "https://gitlab.com", items: [] },
      ],
      tabs: TABS,
    };
    const next = stateWithoutSite(state, "github.com");
    expect(next.cookies.map((c) => c.name)).toEqual(["c", "d"]);
    expect(next.local_storage.map((entry) => entry.origin)).toEqual(["https://gitlab.com"]);
    expect(next.tabs).toEqual(TABS);
  });
});
