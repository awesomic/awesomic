import { ArrowLeftIcon, ArrowRightIcon, DeleteIcon, KeyboardIcon, PlusIcon, XIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { browserErrorCode, closeBrowserTab } from "../../api/browser";
import { useMobileKeyboardTransform } from "../../hooks/use-mobile-keyboard";
import { type BrowserViewerMessage, browserTabPath } from "../../lib/browser-contract";
import { useTabsStore } from "../../stores/tabs-store";
import { MOBILE_NAV_DOCKED_CLASS } from "../prompt/composer-mobile/use-mobile-composer-dock";
import {
  Button,
  ConfirmDialog,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  Toggle,
} from "../ui";
import { cn } from "../ui/cn";
import { SiteIcon } from "./BrowserAddressField";
import { displayHost } from "./browser-address";
import { PHONE_KEYS, phoneKeyMessages } from "./browser-input";
import { useBrowserStore } from "./browser-store";
import { focusBrowserTab, openBrowserUrl } from "./browser-tabs";
import { BROWSER_COPY, closeNeedsConfirm } from "./browser-view-state";

const EMPTY_IDS: string[] = [];

function closeRemoteTab(projectId: string, tabId: string) {
  useBrowserStore.getState().forgetTab(projectId, tabId);
  closeBrowserTab(projectId, tabId).catch((error: unknown) => {
    if (browserErrorCode(error) === "browser_tab_not_found") return;
    console.warn("[browser] closing the remote tab failed", error);
    toast.error("Couldn't close that tab. Try again.");
  });
}

/**
 * Closing a tab from the phone's tab list, as on desktop: a tab the agent is
 * using asks first. The window's only tab cannot go away, so it turns into a
 * new tab (and its remote tab closes) instead of showing "not open".
 */
export function usePhoneTabClose(projectId: string) {
  const [confirming, setConfirming] = useState<{ tabId: string; host: string } | null>(null);

  const closeNow = useCallback(
    (tabId: string) => {
      const local = useTabsStore.getState().tabs.find((tab) => tab.path === browserTabPath(projectId, tabId));
      if (!local) {
        closeRemoteTab(projectId, tabId);
        return;
      }
      // Already confirmed here; the shell's close guard closes the remote tab with the local one.
      if (useTabsStore.getState().tabs.length === 1) openBrowserUrl(projectId);
      useTabsStore.getState().closeTab(local.id, { confirmed: true });
    },
    [projectId],
  );

  const request = useCallback(
    (tabId: string) => {
      const meta = useBrowserStore.getState().tabs[tabId];
      if (closeNeedsConfirm(meta, Date.now())) setConfirming({ tabId, host: meta ? displayHost(meta.url) : "" });
      else closeNow(tabId);
    },
    [closeNow],
  );

  const answer = useCallback(
    (close: boolean) => {
      if (close && confirming) closeNow(confirming.tabId);
      setConfirming(null);
    },
    [closeNow, confirming],
  );

  return { request, confirming, answer };
}

/** The phone's tab switcher: this project's browser tabs, to switch, close, or start a new one. */
export function BrowserTabSheet({ projectId, currentTabId }: { projectId: string; currentTabId: string }) {
  const [open, setOpen] = useState(false);
  const remoteIds = useBrowserStore((state) => state.projectTabs[projectId] ?? EMPTY_IDS);
  const metas = useBrowserStore((state) => state.tabs);
  const gone = useBrowserStore((state) => state.gone);
  const ids = remoteIds.filter((id) => !gone[id]);
  if (!ids.includes(currentTabId)) ids.push(currentTabId);
  const closing = usePhoneTabClose(projectId);

  return (
    <>
      <Drawer open={open} onOpenChange={setOpen}>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={`Tabs (${ids.length})`}
          onClick={() => setOpen(true)}
          className="app-region-no-drag mr-0.5 rounded-md text-xs font-semibold tabular-nums"
        >
          {ids.length}
        </Button>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Browser tabs</DrawerTitle>
            <DrawerDescription>Your tabs in this project. Your agent can use them too.</DrawerDescription>
          </DrawerHeader>
          <ItemGroup className="max-h-[60vh] gap-1 overflow-y-auto px-3 pb-2">
            {ids.map((id) => {
              const meta = metas[id];
              const title = meta?.title || displayHost(meta?.url ?? "") || "New tab";
              return (
                <Item
                  key={id}
                  size="sm"
                  variant={id === currentTabId ? "muted" : "default"}
                  className="cursor-pointer"
                  onClick={() => {
                    setOpen(false);
                    focusBrowserTab(projectId, id, meta?.title);
                  }}
                >
                  <ItemMedia>
                    <SiteIcon url={meta?.url ?? ""} className="size-4" />
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="w-full truncate">{title}</ItemTitle>
                    {meta?.url && <ItemDescription className="truncate">{displayHost(meta.url)}</ItemDescription>}
                  </ItemContent>
                  <ItemActions>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Close ${title}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        // The confirm (if any) sits over the page, not under the sheet.
                        if (closeNeedsConfirm(meta, Date.now())) setOpen(false);
                        closing.request(id);
                      }}
                    >
                      <XIcon />
                    </Button>
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
          <div className="px-3 pt-1 pb-[max(1rem,var(--app-inset-bottom))]">
            <Button
              className="w-full"
              variant="secondary"
              onClick={() => {
                setOpen(false);
                openBrowserUrl(projectId);
              }}
            >
              <PlusIcon />
              New tab
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
      <ConfirmDialog
        open={closing.confirming !== null}
        onOpenChange={(next) => !next && closing.answer(false)}
        title={closing.confirming?.host ? `Close ${closing.confirming.host}?` : "Close this tab?"}
        description={BROWSER_COPY.closeAgentTab}
        confirmLabel="Close tab"
        destructive
        onConfirm={() => closing.answer(true)}
      />
    </>
  );
}

/** Glyph keys draw as icons: system fonts on phones do not all carry ⌫ or arrows. */
const KEY_ICONS: Partial<Record<(typeof PHONE_KEYS)[number]["id"], React.ReactNode>> = {
  Backspace: <DeleteIcon />,
  ArrowLeft: <ArrowLeftIcon />,
  ArrowRight: <ArrowRightIcon />,
};

/**
 * Keys a phone keyboard lacks, docked above it: Esc, Tab, Backspace, Enter,
 * arrows, and sticky Shift / Ctrl that apply to the next key or character.
 * Done (or the phone's own keyboard closing) puts the row away.
 */
export function BrowserKeyRow({
  send,
  sticky,
  onStickyChange,
  onKey,
  onDone,
}: {
  send: (message: BrowserViewerMessage) => void;
  sticky: { shift: boolean; ctrl: boolean };
  onStickyChange: (sticky: { shift: boolean; ctrl: boolean }) => void;
  onKey: () => void;
  onDone: () => void;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const keyboardOpen = useMobileKeyboardTransform(true, rowRef);
  // The phone's keyboard went down (its own close key, or Android's back) without a blur.
  const wasOpen = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  useEffect(() => {
    if (wasOpen.current && !keyboardOpen) onDoneRef.current();
    wasOpen.current = keyboardOpen;
  }, [keyboardOpen]);
  return (
    <div
      ref={rowRef}
      role="toolbar"
      aria-label="Keys"
      className={cn(
        "fixed inset-x-0 z-40",
        // The tab bar hides while the keyboard is up; until then the row sits just above it.
        keyboardOpen ? "bottom-0" : MOBILE_NAV_DOCKED_CLASS,
      )}
      data-keyboard-open={keyboardOpen || undefined}
      // Tapping a key must not take focus from the page's hidden text field.
      onPointerDown={(event) => event.preventDefault()}
    >
      <div className="mx-2 flex items-center gap-1 rounded-xl border bg-background/95 px-2 py-1.5 shadow-md backdrop-blur animate-fade-in">
        <Toggle
          size="sm"
          variant="outline"
          pressed={sticky.shift}
          onPressedChange={(shift) => onStickyChange({ ...sticky, shift })}
          aria-label="Shift"
        >
          Shift
        </Toggle>
        <Toggle
          size="sm"
          variant="outline"
          pressed={sticky.ctrl}
          onPressedChange={(ctrl) => onStickyChange({ ...sticky, ctrl })}
          aria-label="Ctrl"
        >
          Ctrl
        </Toggle>
        {PHONE_KEYS.map((key) => (
          <Button
            key={key.id}
            size="sm"
            variant="outline"
            aria-label={key.name}
            className="min-w-0 flex-1 px-0 text-xs"
            onClick={() => {
              for (const message of phoneKeyMessages(key, sticky)) send(message);
              if (sticky.shift || sticky.ctrl) onStickyChange({ shift: false, ctrl: false });
              onKey();
            }}
          >
            {KEY_ICONS[key.id] ?? key.label}
          </Button>
        ))}
        <Button size="sm" variant="secondary" className="px-2 text-xs" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

/**
 * Whether the phone key row is up. The keyboard button puts it up and gives
 * the page the keyboard; Done takes the keyboard away; the page losing the
 * keyboard (a blur, or the phone's own keyboard going down) puts it away too,
 * and the keyboard button comes back.
 */
export function usePhoneKeyRow(viewportRef: RefObject<{ focus: () => void; blur: () => void } | null>) {
  const [shown, setShown] = useState(false);
  const show = useCallback(() => {
    setShown(true);
    viewportRef.current?.focus();
  }, [viewportRef]);
  const done = useCallback(() => {
    setShown(false);
    viewportRef.current?.blur();
  }, [viewportRef]);
  /** The page lost the keyboard on its own. */
  const keyboardClosed = useCallback(() => setShown(false), []);
  return { shown, show, done, keyboardClosed };
}

/** Opens the phone keyboard on the page. */
export function BrowserKeyboardButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      variant="secondary"
      size="icon"
      aria-label="Type on the page"
      onClick={onClick}
      className="absolute right-3 bottom-3 z-10 rounded-full shadow-md"
    >
      <KeyboardIcon />
    </Button>
  );
}
