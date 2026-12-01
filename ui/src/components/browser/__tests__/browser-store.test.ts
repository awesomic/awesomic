import { beforeEach, describe, expect, test } from "bun:test";
import type { BrowserSession, BrowserTab } from "../../../api/browser";
import { useBrowserStore } from "../browser-store";

const PROJECT = "33333333-3333-4333-8333-333333333331";
const TAB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function tab(url: string): BrowserTab {
  return {
    tabId: TAB,
    url,
    title: "Example",
    faviconUrl: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    agentActiveAt: null,
    userControlUntil: null,
  };
}

function session(state: BrowserSession["state"], tabs: BrowserTab[] = []): BrowserSession {
  return { state, stage: state === "starting" ? "starting_browser" : null, reason: null, tabs };
}

beforeEach(() => {
  useBrowserStore.setState({ sessions: {}, tabs: {}, projectTabs: {}, listed: {}, gone: {} });
});

describe("applySession", () => {
  test("an asleep read keeps the start this window is showing", () => {
    useBrowserStore.getState().applySession(PROJECT, session("starting"), 1000);
    const starting = useBrowserStore.getState().sessions[PROJECT];
    useBrowserStore.getState().applySession(PROJECT, session("asleep", [tab("https://example.com/")]));
    expect(useBrowserStore.getState().sessions[PROJECT]).toBe(starting);
    expect(useBrowserStore.getState().projectTabs[PROJECT]).toEqual([TAB]);
  });

  test("an asleep read with no view sets none and never marks tabs gone", () => {
    useBrowserStore.getState().applySession(PROJECT, session("asleep", [tab("https://example.com/")]));
    useBrowserStore.getState().applySession(PROJECT, session("asleep"));
    expect(useBrowserStore.getState().sessions[PROJECT]).toBeUndefined();
    expect(useBrowserStore.getState().gone[TAB]).toBeUndefined();
  });

  test("a ready session replaces the view", () => {
    useBrowserStore.getState().applySession(PROJECT, session("starting"), 1000);
    useBrowserStore.getState().applySession(PROJECT, session("ready"));
    expect(useBrowserStore.getState().sessions[PROJECT]).toEqual({ status: "ready" });
  });

  test("only a session read makes the tab list known; a tab landing on its own does not", () => {
    useBrowserStore.getState().upsertTab(PROJECT, tab("https://example.com/"));
    expect(useBrowserStore.getState().listed[PROJECT]).toBeUndefined();
    useBrowserStore.getState().applySession(PROJECT, session("asleep"));
    expect(useBrowserStore.getState().listed[PROJECT]).toBe(true);
  });
});
