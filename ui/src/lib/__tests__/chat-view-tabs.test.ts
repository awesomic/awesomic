import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveAgentViewPanelItems } from "../../components/task/agent-view-items";
import type { LayoutNode } from "../../stores/tabs-layout";
import type { TabDescriptor } from "../../stores/tabs-store";
import {
  chatPaneOf,
  chatSearchOf,
  chatSplitRatio,
  chatViewOfPath,
  companionPaneOf,
  companionPathOf,
  findViewTab,
  focusedChatTabId,
  followChatSession,
  isStandaloneViewSearch,
  resolveViewOpen,
  shouldHoistPanels,
  splitViewTabs,
  standaloneViewPath,
  standaloneViewSearch,
  viewTabFollowsChat,
  viewTabLabel,
  viewTabOwners,
  viewTabTarget,
  viewTabTitle,
} from "../chat-view-tabs";
import { setVideoStudioEnabledForTests } from "../video-studio-availability";

beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

const CHAT = "/tasks/t1";
const PREVIEW = "/tasks/t1?view=preview&file=a.html&layout=full";
const FILES = "/tasks/t1?view=files&layout=full";

function tab(id: string, path: string): TabDescriptor {
  return { id, kind: "chat", path, title: id };
}

function row(a: LayoutNode, b: LayoutNode): LayoutNode {
  return { type: "split", id: `split-${a.id}-${b.id}`, direction: "row", ratio: 0.5, a, b };
}

const pane = (id: string, tabId: string): LayoutNode => ({ type: "pane", id, tabId });

describe("shouldHoistPanels", () => {
  test("hoists only a desktop chat in a pane of the tab workspace", () => {
    const base = {
      inPane: true,
      mobileViewport: false,
      tabletCompact: false,
      embedded: false,
      layout: "split" as const,
    };
    expect(shouldHoistPanels(base)).toBe(true);
    expect(shouldHoistPanels({ ...base, inPane: false })).toBe(false);
    expect(shouldHoistPanels({ ...base, mobileViewport: true })).toBe(false);
    // An upright iPad opens a view over its chat, not in a pane that halves the screen.
    expect(shouldHoistPanels({ ...base, tabletCompact: true })).toBe(false);
    expect(shouldHoistPanels({ ...base, embedded: true })).toBe(false);
    // A view tab is the panel itself; it has nothing to hoist.
    expect(shouldHoistPanels({ ...base, layout: "full" })).toBe(false);
  });
});

describe("chat paths", () => {
  test("the chat's own query keeps every param but the panel's", () => {
    expect(chatSearchOf("?session=s1&view=preview&file=a.html&layout=full")).toBe("?session=s1");
    expect(chatSearchOf("?view=files&folder=Brand")).toBe("");
    expect(chatSearchOf("")).toBe("");
  });

  test("reads which chat a tab belongs to and which view it shows", () => {
    expect(chatViewOfPath(PREVIEW)).toMatchObject({ chatPath: CHAT, full: true, state: { mode: "preview" } });
    expect(chatViewOfPath("/tasks/t1?session=s1")).toMatchObject({
      chatPath: "/tasks/t1?session=s1",
      full: false,
      state: { mode: "chat" },
    });
    expect(chatViewOfPath("/projects/p1/chats")).toBeNull();
    expect(chatViewOfPath("/tasks/t1/extra")).toBeNull();
  });
});

describe("panes of a chat", () => {
  const tabs = [tab("chat", CHAT), tab("preview", PREVIEW), tab("other", "/tasks/t2?view=files&layout=full")];

  test("finds the chat's pane and the pane showing one of its views", () => {
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    expect(chatPaneOf(layout, tabs, CHAT)?.id).toBe("p-chat");
    expect(companionPaneOf(layout, tabs, CHAT)?.id).toBe("p-view");
    expect(companionPathOf(layout, tabs, CHAT)).toBe(PREVIEW);
  });

  test("another chat's view, or a view off screen, is no companion", () => {
    const layout = row(pane("p-chat", "chat"), pane("p-other", "other"));
    expect(companionPaneOf(layout, tabs, CHAT)).toBeNull();
    expect(companionPathOf(layout, tabs, CHAT)).toBeNull();
    expect(companionPaneOf(pane("p-chat", "chat"), tabs, CHAT)).toBeNull();
  });

  test("a different session of the same chat is a different chat", () => {
    const sessionTabs = [tab("chat", "/tasks/t1?session=s2"), tab("preview", PREVIEW)];
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    expect(companionPaneOf(layout, sessionTabs, "/tasks/t1?session=s2")).toBeNull();
    expect(chatPaneOf(layout, sessionTabs, CHAT)).toBeNull();
  });
});

describe("viewTabFollowsChat", () => {
  const tabs = [tab("chat", CHAT), tab("files", FILES)];
  const layout = row(pane("p-chat", "chat"), pane("p-files", "files"));
  const base = { layout, tabs, chatPath: CHAT, fullViewInPane: true };

  test("a split window: the view follows the chat's stream beside it", () => {
    expect(viewTabFollowsChat({ ...base, focusedPaneId: "p-files", singlePane: false })).toBe(true);
    expect(viewTabFollowsChat({ ...base, focusedPaneId: "p-chat", singlePane: false })).toBe(true);
  });

  test("one pane at a time with the view focused: the chat is hidden, so the view streams itself", () => {
    // An iPad turned upright keeps the split in its layout but draws only the
    // focused pane; the hidden chat page drops its stream.
    expect(viewTabFollowsChat({ ...base, focusedPaneId: "p-files", singlePane: true })).toBe(false);
  });

  test("one pane at a time with the chat focused: the view is hidden anyway and may follow", () => {
    expect(viewTabFollowsChat({ ...base, focusedPaneId: "p-chat", singlePane: true })).toBe(true);
  });

  test("no chat in the layout, or a page that is not a full view, never follows", () => {
    const alone = pane("p-files", "files");
    expect(viewTabFollowsChat({ ...base, layout: alone, focusedPaneId: "p-files", singlePane: false })).toBe(false);
    expect(viewTabFollowsChat({ ...base, fullViewInPane: false, focusedPaneId: "p-files", singlePane: false })).toBe(
      false,
    );
  });
});

describe("view tabs", () => {
  test("names a view after itself and its chat", () => {
    expect(viewTabTitle({ mode: "preview", filePath: null }, "Launch")).toBe("Preview · Launch");
    expect(viewTabTitle({ mode: "preview", filePath: "pages/home.html" }, "Launch")).toBe("home.html · Launch");
    expect(viewTabTitle({ mode: "files", filePath: null }, "Launch")).toBe("Files · Launch");
    expect(viewTabTitle({ mode: "video", filePath: null }, null)).toBe("Video Studio");
    expect(viewTabTitle({ mode: "skills", filePath: null }, "  ")).toBe("Skills");
  });

  test("a view's tab is the chat's address with the view, its params and the full layout", () => {
    expect(viewTabTarget("/tasks/t1?session=s1", { mode: "preview", filePath: "a.html" }, "Launch")).toEqual({
      kind: "preview",
      path: "/tasks/t1?session=s1&view=preview&file=a.html&layout=full",
      title: "a.html · Launch",
    });
    expect(viewTabTarget(CHAT, { mode: "files", filePath: null }, "Launch")).toEqual({
      kind: "file",
      path: "/tasks/t1?view=files&layout=full",
      title: "Files · Launch",
    });
    expect(viewTabTarget(CHAT, { mode: "video", videoProjectId: "v1", videoShotId: "s1" }, null)?.path).toBe(
      "/tasks/t1?view=video&video=v1&shot=s1&layout=full",
    );
  });

  test("Publish's Settings tab carries its sub-tab, and never leaks it into the chat's address", () => {
    const target = viewTabTarget(
      "/tasks/t1?session=s1",
      { mode: "settings", filePath: null, settingsTab: "publishing" },
      "Launch",
    );
    expect(target?.path).toBe("/tasks/t1?session=s1&tab=publishing&view=settings&layout=full");
    expect(chatViewOfPath(target?.path ?? "")?.chatPath).toBe("/tasks/t1?session=s1");
    expect(chatSearchOf("?view=settings&tab=publishing&session=s1")).toBe("?session=s1");
  });

  test("a mode that is no view of the chat has no tab", () => {
    expect(viewTabTarget(CHAT, { mode: "chat" }, "Launch")).toBeNull();
    expect(viewTabTarget(CHAT, { mode: "chats" }, "Launch")).toBeNull();
    expect(viewTabTarget(CHAT, { mode: "canvas" }, "Launch")).toBeNull();
  });

  test("the Server view is a view of the chat, so it opens as a tab beside it", () => {
    // A desktop chat hands its views to tabs beside it. A mode that is not one
    // of them has no tab, so its launcher would do nothing at all.
    expect(viewTabTarget(CHAT, { mode: "server", filePath: null }, "Launch")).toEqual({
      kind: "preview",
      path: "/tasks/t1?view=server&layout=full",
      title: "Server · Launch",
    });
  });

  test("every panel the chat rail offers opens as a view beside it", () => {
    const offered = resolveAgentViewPanelItems({
      showApp: true,
      showServer: true,
      showVideo: true,
      showSettings: true,
    });
    for (const item of offered) {
      expect({ mode: item.mode, target: viewTabTarget(CHAT, { mode: item.mode, filePath: null }, "Launch") }).toEqual({
        mode: item.mode,
        target: expect.anything(),
      });
    }
  });
});

describe("resolveViewOpen", () => {
  const chat = tab("chat", CHAT);

  test("with no view on screen the view opens beside the chat", () => {
    expect(
      resolveViewOpen({ layout: pane("p-chat", "chat"), tabs: [chat], chatPath: CHAT, targetPath: PREVIEW }),
    ).toEqual({
      kind: "beside",
      path: PREVIEW,
      replacePaneId: null,
    });
  });

  test("a view already on screen is focused where it is, whatever order its params were written in", () => {
    const tabs = [chat, tab("preview", PREVIEW)];
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    const reordered = "/tasks/t1?layout=full&file=a.html&view=preview";
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: reordered })).toEqual({
      kind: "focus",
      tabId: "preview",
      paneId: "p-view",
    });
  });

  test("another view of the chat on screen is the slot: the new view becomes another inner tab in it", () => {
    const tabs = [chat, tab("preview", PREVIEW)];
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: FILES })).toEqual({
      kind: "beside",
      path: FILES,
      replacePaneId: "p-view",
    });
  });

  test("a view that already has a tab off screen swaps into the slot instead of duplicating", () => {
    const tabs = [chat, tab("preview", PREVIEW), tab("files", FILES)];
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: "/tasks/t1?layout=full&view=files" })).toEqual({
      kind: "beside",
      path: FILES,
      replacePaneId: "p-view",
      tabId: "files",
    });
    expect(resolveViewOpen({ layout: pane("p-chat", "chat"), tabs, chatPath: CHAT, targetPath: FILES })).toEqual({
      kind: "beside",
      path: FILES,
      replacePaneId: null,
      tabId: "files",
    });
  });
});

describe("chatSplitRatio", () => {
  test("gives the chat the split's old default width", () => {
    // 440px of a 1400px pane is the chat; the view takes the rest.
    expect(chatSplitRatio(1400, null)).toBeCloseTo(440 / 1400);
  });

  test("follows the width the person last dragged the split to", () => {
    expect(chatSplitRatio(1400, 0.6)).toBeCloseTo(0.4);
  });

  test("keeps both sides above their minimums", () => {
    // 900px: the view needs 400px and the chat 360px; 440px still fits.
    expect(chatSplitRatio(900, 0.95)).toBeCloseTo(360 / 900);
    expect(chatSplitRatio(900, 0.1)).toBeCloseTo(500 / 900);
  });

  test("an unmeasured pane splits evenly", () => {
    expect(chatSplitRatio(0, null)).toBe(0.5);
  });
});

describe("focusedChatTabId", () => {
  const tabs = [
    tab("chat", CHAT),
    tab("preview", PREVIEW),
    tab("page", "/recents"),
    tab("orphan", "/tasks/t9?view=files&layout=full"),
  ];

  test("a chat is its own; a view belongs to the chat it opened from", () => {
    expect(focusedChatTabId(tabs, "chat")).toBe("chat");
    expect(focusedChatTabId(tabs, "preview")).toBe("chat");
  });

  test("any other page, or a view whose chat is closed, has no chat", () => {
    expect(focusedChatTabId(tabs, "page")).toBeNull();
    expect(focusedChatTabId(tabs, "orphan")).toBeNull();
    expect(focusedChatTabId(tabs, null)).toBeNull();
  });
});

describe("viewTabOwners", () => {
  const chat = (id: string, path: string): TabDescriptor => ({ id, kind: "chat", path, title: id });
  const view = (id: string, path: string): TabDescriptor => ({ id, kind: "preview", path, title: id });

  test("a view belongs to its chat's tab, whatever view it is", () => {
    const tabs = [
      chat("a", "/tasks/a"),
      chat("b", "/tasks/b"),
      view("pa", "/tasks/a?view=preview&layout=full"),
      view("fa", "/tasks/a?view=files&layout=full"),
    ];
    expect([...viewTabOwners(tabs)]).toEqual([
      ["pa", "a"],
      ["fa", "a"],
    ]);
  });

  test("a view of a chat that is not open has no owner, and other pages never do", () => {
    const tabs = [
      chat("b", "/tasks/b"),
      view("pa", "/tasks/a?view=preview&layout=full"),
      view("home", "/recents"),
      view("chats", "/projects/p1/chats"),
    ];
    expect(viewTabOwners(tabs).size).toBe(0);
  });

  test("the session a chat shows is part of its identity", () => {
    const tabs = [chat("s1", "/tasks/a?session=one"), view("v2", "/tasks/a?session=two&view=preview&layout=full")];
    expect(viewTabOwners(tabs).size).toBe(0);
    expect(viewTabOwners([...tabs, chat("s2", "/tasks/a?session=two")]).get("v2")).toBe("s2");
  });
});

describe("standalone views", () => {
  test("fullscreen marks the view's address and the mark is read back", () => {
    expect(isStandaloneViewSearch("?view=preview&layout=full")).toBe(false);
    const marked = standaloneViewSearch("?view=preview&layout=full&file=a.html");
    expect(marked).toBe("?view=preview&layout=full&file=a.html&standalone=1");
    expect(isStandaloneViewSearch(marked)).toBe(true);
  });

  test("a result card of an archived session opens its file from that session, not the chat's current one", () => {
    const view = "/tasks/t1?session=current&view=preview&file=a.html&layout=full";
    const archived = new URLSearchParams(standaloneViewPath(view, "archived").split("?")[1]);
    expect(archived.get("session")).toBe("archived");
    expect(archived.get("file")).toBe("a.html");
    expect(isStandaloneViewSearch(`?${archived.toString()}`)).toBe(true);
    // No session named: the chat's own survives, as before.
    expect(new URLSearchParams(standaloneViewPath(view).split("?")[1]).get("session")).toBe("current");
    expect(standaloneViewPath("/tasks/t1?view=preview&layout=full", "s9")).toBe(
      "/tasks/t1?view=preview&layout=full&session=s9&standalone=1",
    );
  });

  test("a standalone view is no inner tab of its chat, so it keeps a chip of its own", () => {
    const tabs: TabDescriptor[] = [
      { id: "chat", kind: "chat", path: "/tasks/t1", title: "Chat" },
      { id: "inner", kind: "preview", path: "/tasks/t1?view=preview&layout=full", title: "Preview" },
      {
        id: "full",
        kind: "preview",
        path: `/tasks/t1${standaloneViewSearch("?view=preview&layout=full")}`,
        title: "Preview",
      },
    ];
    expect([...viewTabOwners(tabs)]).toEqual([["inner", "chat"]]);
  });

  test("an inner tab reads as its view's name", () => {
    expect(viewTabLabel("/tasks/t1?view=files&layout=full").label).toBe("Files");
    expect(viewTabLabel("/tasks/t1?view=preview&file=a.html&layout=full").label).toBe("Preview");
    expect(viewTabLabel("/tasks/t1?view=video&layout=full").label).toBe("Video Studio");
  });
});

describe("one tab per view", () => {
  const chat = tab("chat", CHAT);
  const PREVIEW_BARE = "/tasks/t1?view=preview&layout=full";
  const tabs = [
    chat,
    tab("preview", PREVIEW),
    tab("files", FILES),
    tab("other-preview", "/tasks/t2?view=preview&layout=full"),
  ];

  test("the chat's tab for a view is found whatever file the address names, and never another chat's", () => {
    expect(findViewTab(tabs, CHAT, PREVIEW_BARE)?.id).toBe("preview");
    expect(findViewTab(tabs, CHAT, "/tasks/t1?view=preview&file=z.html&layout=full")?.id).toBe("preview");
    expect(findViewTab(tabs, CHAT, FILES)?.id).toBe("files");
    expect(findViewTab([chat], CHAT, PREVIEW_BARE)).toBeUndefined();
    expect(findViewTab([tab("other", "/tasks/t2?view=preview&layout=full")], CHAT, PREVIEW_BARE)).toBeUndefined();
  });

  test("a view that is open under another address is focused, never opened a second time", () => {
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: PREVIEW_BARE, reuse: true })).toEqual({
      kind: "focus",
      tabId: "preview",
      paneId: "p-view",
    });
  });

  test("an open view that is not shown swaps into the slot instead of opening again", () => {
    const layout = row(pane("p-chat", "chat"), pane("p-view", "files"));
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: PREVIEW_BARE, reuse: true })).toEqual({
      kind: "beside",
      path: PREVIEW,
      replacePaneId: "p-view",
      tabId: "preview",
    });
  });

  test("a specific address points the open tab at it; a plain open leaves it where it is", () => {
    const layout = row(pane("p-chat", "chat"), pane("p-view", "preview"));
    const specific = "/tasks/t1?view=preview&file=z.html&layout=full";
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: specific })).toMatchObject({
      kind: "focus",
      navigate: specific,
    });
    expect(resolveViewOpen({ layout, tabs, chatPath: CHAT, targetPath: specific, reuse: true })).not.toHaveProperty(
      "navigate",
    );
  });
});

describe("splitViewTabs", () => {
  const pane = (id: string, tabId: string) => ({ type: "pane" as const, id, tabId });
  const row = (a: ReturnType<typeof pane>, b: ReturnType<typeof pane>) => ({
    type: "split" as const,
    id: `s-${a.id}`,
    direction: "row" as const,
    ratio: 0.5,
    a,
    b,
  });
  const owners = new Map([
    ["pa", "a"],
    ["fa", "a"],
    ["pb", "b"],
  ]);

  test("each chat's chip takes the view its split shows, on screen or parked", () => {
    const screen = row(pane("p1", "a"), pane("p2", "pa"));
    const parked = row(pane("p3", "b"), pane("p4", "pb"));
    expect([...splitViewTabs([screen, parked], owners, "a")]).toEqual([
      ["a", "pa"],
      ["b", "pb"],
    ]);
  });

  test("a chat's other open views are not shown in its chip: only the one with a pane", () => {
    const screen = row(pane("p1", "a"), pane("p2", "fa"));
    expect(splitViewTabs([screen], owners, "a").get("a")).toBe("fa");
  });

  test("a chat alone, or no layout at all, has no second half", () => {
    expect(splitViewTabs([pane("p1", "a"), null], owners, "a").size).toBe(0);
  });
});

describe("followChatSession", () => {
  const view = (id: string, path: string) => ({ id, kind: "preview" as const, path, title: id });

  test("moves the chat's views to the session the chat moved to, and no one else's", () => {
    const tabs = [
      view("pa", "/tasks/a?session=one&view=preview&layout=full"),
      view("fa", "/tasks/a?session=one&view=files&layout=full"),
      view("pb", "/tasks/b?session=one&view=preview&layout=full"),
      view("pa2", "/tasks/a?session=two&view=preview&layout=full"),
    ];
    const moved = followChatSession(tabs, "/tasks/a?session=one", "/tasks/a?session=three");
    expect(moved.map((tab) => tab.path)).toEqual([
      "/tasks/a?session=three&view=preview&layout=full",
      "/tasks/a?session=three&view=files&layout=full",
      "/tasks/b?session=one&view=preview&layout=full",
      "/tasks/a?session=two&view=preview&layout=full",
    ]);
  });

  test("a chat that drops its session takes its views' session away", () => {
    const tabs = [view("pa", "/tasks/a?session=one&view=preview&layout=full")];
    const moved = followChatSession(tabs, "/tasks/a?session=one", "/tasks/a");
    expect(moved[0]?.path).toBe("/tasks/a?view=preview&layout=full");
  });
});
