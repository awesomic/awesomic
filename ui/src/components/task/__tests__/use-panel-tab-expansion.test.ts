import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentV2RouteMode } from "../../../lib/agent-v2-route-state";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { chatTabSearch, expandedPanelSearch, panelTabActions } from "../use-panel-tab-expansion";

installStoragePolyfills();

const TASK = "/tasks/t1";

function expansionAt(search: string, mode: AgentV2RouteMode, canLeaveVideoMode = async () => true) {
  return panelTabActions({
    pathname: TASK,
    search,
    mode,
    tabStripAvailable: true,
    taskTitle: "Launch page",
    canLeaveVideoMode,
  });
}

/** What route sync does when the page lands on an address: the active tab follows it. */
function landOn(search: string) {
  useTabsStore.getState().syncRouteTab({ kind: "preview", path: `${TASK}${search}`, title: "Panel" });
}

function tabsSnapshot() {
  const { tabs, activeTabId } = useTabsStore.getState();
  return { paths: tabs.map((tab) => `${tab.kind} ${tab.path}`), active: tabs.find((tab) => tab.id === activeTabId) };
}

describe("panel tab paths", () => {
  test("the chat keeps its session and drops the panel, its file and the full layout", () => {
    expect(chatTabSearch("?session=s1&view=preview&file=a.html&layout=full")).toBe("?session=s1");
    expect(chatTabSearch("?view=files")).toBe("");
  });

  test("an expanded panel keeps its panel, file and session", () => {
    expect(expandedPanelSearch("?session=s1&view=preview&file=pages%2Fabout.html")).toBe(
      "?session=s1&view=preview&file=pages%2Fabout.html&layout=full",
    );
  });
});

describe("expanding a panel into its own tab", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    useTabsStore.setState({
      tabs: [{ id: "chat", kind: "preview", path: `${TASK}?view=preview&file=a.html`, title: "a.html" }],
      activeTabId: "chat",
      activationSeq: 0,
      layout: null,
      focusedPaneId: null,
    });
  });

  test("each panel opens once in its own tab, and Back to chat returns to the chat's tab", async () => {
    await expansionAt("?view=preview&file=a.html", "preview").previewActionProps.onOpenInTab?.();
    expect(tabsSnapshot().paths).toEqual([`chat ${TASK}`, `preview ${TASK}?view=preview&file=a.html&layout=full`]);
    expect(tabsSnapshot().active).toMatchObject({ kind: "preview", title: "a.html" });

    // The chat's tab carries the chat's name again, and Back to chat lands on it.
    await expansionAt("?view=preview&file=a.html&layout=full", "preview").toolbarProps.onBackToChat?.();
    expect(tabsSnapshot().active).toMatchObject({ id: "chat", kind: "chat", path: TASK, title: "Launch page" });

    // Expanding the same panel again reuses its tab.
    landOn("?view=preview&file=a.html");
    await expansionAt("?view=preview&file=a.html", "preview").previewActionProps.onOpenInTab?.();
    expect(tabsSnapshot().paths).toHaveLength(2);

    // Another panel of the same chat gets a tab of its own.
    useTabsStore.getState().activateTab("chat");
    landOn("?view=files");
    await expansionAt("?view=files", "files").toolbarProps.onOpenInTab?.();
    expect(tabsSnapshot().paths).toEqual([
      `chat ${TASK}`,
      `preview ${TASK}?view=preview&file=a.html&layout=full`,
      `file ${TASK}?view=files&layout=full`,
    ]);
    expect(tabsSnapshot().active).toMatchObject({ kind: "file", title: "Files" });
  });

  test("a second click before the new tab loads changes nothing more", async () => {
    const actions = expansionAt("?view=preview&file=a.html", "preview");
    await actions.previewActionProps.onOpenInTab?.();
    await actions.previewActionProps.onOpenInTab?.();
    expect(tabsSnapshot().paths).toEqual([`chat ${TASK}`, `preview ${TASK}?view=preview&file=a.html&layout=full`]);
  });

  test("Back to chat finds the chat's tab even after it opened another panel", async () => {
    await expansionAt("?view=preview&file=a.html", "preview").previewActionProps.onOpenInTab?.();
    const expandedId = useTabsStore.getState().activeTabId ?? "";
    useTabsStore.getState().activateTab("chat");
    landOn("?view=skills");
    useTabsStore.getState().activateTab(expandedId);

    await expansionAt("?view=preview&file=a.html&layout=full", "preview").toolbarProps.onBackToChat?.();
    expect(tabsSnapshot().paths).toHaveLength(2);
    expect(tabsSnapshot().active?.id).toBe("chat");
  });

  test("offers no expand where a panel cannot leave the chat, and keeps the video canvas guard", async () => {
    expect(expansionAt("?view=chats", "chats").toolbarProps).toEqual({});
    expect(
      panelTabActions({
        pathname: TASK,
        search: "?view=files",
        mode: "files",
        tabStripAvailable: false,
        taskTitle: "Launch page",
        canLeaveVideoMode: async () => true,
      }).toolbarProps,
    ).toEqual({});

    const refuse = async () => false;
    await expansionAt("?view=preview&file=a.html", "preview", refuse).previewActionProps.onOpenInTab?.();
    await expansionAt("?view=preview&file=a.html&layout=full", "preview", refuse).toolbarProps.onBackToChat?.();
    expect(tabsSnapshot().paths).toEqual([`preview ${TASK}?view=preview&file=a.html`]);
  });
});
