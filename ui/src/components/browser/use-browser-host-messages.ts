import { type RefObject, useCallback, useState } from "react";
import { toast } from "sonner";
import { browserTabFromWire } from "../../api/browser";
import type { BrowserHostMessage } from "../../lib/browser-contract";
import { openExternalUrl } from "../../lib/desktop-external-links";
import type { BrowserViewportHandle } from "./BrowserViewport";
import { useBrowserStore } from "./browser-store";
import { focusBrowserTab } from "./browser-tabs";
import { BROWSER_COPY, blockedAfterNavigation, isPageOpenedTab } from "./browser-view-state";

/**
 * What the computer's browser says about the watched tab, applied: page facts
 * to the store, page dialogs and file pickers to the viewport, and the
 * crashed / blocked / slow-connection states this tab shows.
 */
export function useBrowserHostMessages({
  projectId,
  tabId,
  viewportRef,
}: {
  projectId: string;
  tabId: string;
  viewportRef: RefObject<BrowserViewportHandle | null>;
}) {
  const [crashed, setCrashed] = useState(false);
  const [degraded, setDegraded] = useState(false);
  /** The host Awesomic kept this tab from loading, while the tab is still on it. */
  const [blocked, setBlocked] = useState<string | null>(null);

  const onMessage = useCallback(
    (message: BrowserHostMessage) => {
      const store = useBrowserStore.getState();
      switch (message.type) {
        case "tab": {
          const next = browserTabFromWire(message.tab);
          if (!next) return;
          const opened = isPageOpenedTab(tabId, next.tabId, store.projectTabs[projectId] ?? []);
          store.upsertTab(projectId, next);
          // Like any browser, a tab the watched page opens comes to the front.
          if (opened) focusBrowserTab(projectId, next.tabId, next.title);
          setCrashed(false);
          return;
        }
        case "navigated":
          store.patchTab(message.tab_id, { url: message.url, title: message.title });
          setCrashed(false);
          if (message.tab_id === tabId) setBlocked((current) => blockedAfterNavigation(current, message.url));
          return;
        case "dialog":
          viewportRef.current?.showDialog({
            kind: message.kind,
            message: message.message,
            ...(message.default_prompt !== undefined ? { defaultPrompt: message.default_prompt } : {}),
          });
          return;
        case "file_chooser":
          viewportRef.current?.showFileChooser(message.multiple);
          return;
        case "download_blocked":
          toast(BROWSER_COPY.downloadBlocked, {
            action: {
              label: "Open in your browser",
              onClick: () => {
                const url = useBrowserStore.getState().tabs[tabId]?.url;
                if (url) openExternalUrl(url);
              },
            },
          });
          return;
        case "degraded":
          setDegraded(message.value);
          return;
        case "crashed":
          setCrashed(true);
          return;
        case "blocked":
          setBlocked(message.host);
          return;
        case "closed":
          store.markGone(tabId);
          return;
      }
    },
    [projectId, tabId, viewportRef],
  );

  return { onMessage, crashed, setCrashed, degraded, blocked, setBlocked };
}
