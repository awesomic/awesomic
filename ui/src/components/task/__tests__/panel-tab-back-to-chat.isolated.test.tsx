import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { useTabRouteSync } from "../../../hooks/use-tab-route-sync";
import { type AgentV2RouteMode, readAgentV2RouteState } from "../../../lib/agent-v2-route-state";
import { useVideoRouteModeSync } from "../../../lib/video-studio-navigation";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { usePanelTabExpansion } from "../use-panel-tab-expansion";

// The mounted page: the route state, the page's route-to-mode sync, the panel's own
// tab hook and the tab route sync that owns navigation — the real parts, wired the
// way `AgentV2Page` wires them. It runs in its own process because Radix and the
// router pick their hooks when the module first loads.
installStoragePolyfills();

const TASK = "/tasks/t1";
const EXPANDED = `${TASK}?view=preview&file=a.html&layout=full`;

function Task() {
  const [searchParams] = useSearchParams();
  const routeState = readAgentV2RouteState(searchParams);
  const [mode, setMode] = useState<AgentV2RouteMode>(routeState.mode);
  const canLeaveCanonicalRef = useRef<(() => boolean) | null>(null);
  useVideoRouteModeSync({
    routeMode: routeState.mode,
    currentMode: mode,
    canLeaveCanonicalRef,
    setMode,
    restoreVideoRoute: () => {},
  });
  const expansion = usePanelTabExpansion({
    mode,
    tabStripAvailable: true,
    taskTitle: "Launch page",
    canLeaveVideoMode: async () => true,
  });
  useTabRouteSync();
  const location = useLocation();
  // The page keeps the chat mounted and the panel beside it; `isSplitOpen` is
  // what decides which of the two the reader sees.
  const isSplitOpen = mode !== "chat";
  return (
    <>
      <output>{`${location.pathname}${location.search}`}</output>
      <span data-mode={mode}>{mode}</span>
      <span data-split={String(isSplitOpen)}>{isSplitOpen ? "panel" : "chat"}</span>
      <button type="button" onClick={() => expansion.toolbarProps.onBackToChat?.()}>
        Back to chat
      </button>
    </>
  );
}

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("Back to chat from a panel's own tab", () => {
  test("the page shows the chat again, not the panel it left", async () => {
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");

    // The chat's tab and the panel's own tab, both on the same task.
    useTabsStore.setState({
      tabs: [
        { id: "chat", kind: "chat", path: TASK, title: "Launch page" },
        { id: "expanded", kind: "preview", path: EXPANDED, title: "a.html" },
      ],
      activeTabId: "expanded",
      activationSeq: 0,
      layout: null,
      focusedPaneId: null,
    });

    root = createRoot(container as unknown as HTMLElement);
    await act(async () =>
      root?.render(
        <MemoryRouter initialEntries={[EXPANDED]}>
          <Routes>
            <Route path="/tasks/:taskId" element={<Task />} />
          </Routes>
        </MemoryRouter>,
      ),
    );

    expect(container.querySelector("[data-mode]")?.textContent).toBe("preview");
    expect(container.querySelector("[data-split]")?.textContent).toBe("panel");

    const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === "Back to chat");
    if (!(button instanceof HTMLElement)) throw new Error("missing Back to chat");
    await act(async () => button.click());

    // The route moved to the chat's tab, and the page followed it: the panel is
    // closed and the chat is what the reader gets.
    expect(container.querySelector("output")?.textContent).toBe(TASK);
    expect(container.querySelector("[data-mode]")?.textContent).toBe("chat");
    expect(container.querySelector("[data-split]")?.textContent).toBe("chat");
    expect(useTabsStore.getState().activeTabId).toBe("chat");
  });
});
