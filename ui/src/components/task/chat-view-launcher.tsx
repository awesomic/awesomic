import type { MouseEvent, ReactElement } from "react";
import type { AgentViewPanelItem, AgentViewPanelMode } from "@/components/task/agent-view-items";
import type { ChatMenuItem } from "@/components/task/chat-menu";
import { chatViewShortcutLabel, useChatViewShortcuts } from "@/components/task/chat-view-shortcuts";
import { Button, Kbd, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";
import { focusedChatTabId } from "@/lib/chat-view-tabs";
import { middleClickProps } from "@/lib/tab-targets";
import { useTabsStore } from "@/stores/tabs-store";

/** The one view the header names outright; every other view sits in the chat's More menu. */
const INLINE_VIEWS: readonly AgentViewPanelMode[] = ["preview"];

type LaunchOptions = { background?: boolean };

interface ChatViewLauncherProps {
  views: AgentViewPanelItem[];
  /** The view beside the chat right now; its button shows pressed and closes it. */
  activeMode: AgentV2RouteMode | null;
  onToggle: (mode: AgentViewPanelMode, options?: LaunchOptions) => void;
  /**
   * The chat page's own tab; null when the page does not hoist its views. Only
   * the chat the focused tab belongs to answers the keyboard.
   */
  shortcutsTabId: string | null;
}

/**
 * The launcher's views as rows of the chat's menu. A touch header too narrow for
 * the launcher (the chat beside a view on a landscape iPad) hides it, and the
 * menu is where the same views stay in reach; a row opens its view, never closes it.
 */
export function chatViewMenuItems(
  views: AgentViewPanelItem[],
  onToggle: (mode: AgentViewPanelMode, options: { toggle: false }) => void,
): ChatMenuItem[] {
  return views.map(({ mode, label, icon }) => ({
    key: mode,
    label,
    icon,
    onSelect: () => onToggle(mode, { toggle: false }),
  }));
}

/** ⌘-click (Ctrl-click elsewhere) adds the view's tab without leaving the chat, as a browser does. */
function backgroundClick(event: MouseEvent): LaunchOptions {
  return { background: event.metaKey || event.ctrlKey };
}

/**
 * The chat header's view launcher, in place of the page's right rail when the
 * chat's views open as tabs beside it: Preview by name; Files, the other
 * views and Apps wait in the chat's More menu. A click opens the view beside the chat;
 * clicking the view already there closes it; ⌘-click or a middle click adds
 * its tab in the background.
 */
export function ChatViewLauncher({ views, activeMode, onToggle, shortcutsTabId }: ChatViewLauncherProps): ReactElement {
  // Read here, not by the page: focus moves between panes often, and only this
  // launcher needs to know.
  const shortcutsEnabled = useTabsStore(
    (state) => shortcutsTabId !== null && focusedChatTabId(state.tabs, state.activeTabId) === shortcutsTabId,
  );
  useChatViewShortcuts(shortcutsEnabled, views, onToggle);
  const inline = views.filter((view) => INLINE_VIEWS.includes(view.mode));

  return (
    <div className="flex items-center gap-1">
      {inline.map(({ mode, label, icon: Icon }) => {
        const shortcut = chatViewShortcutLabel(mode);
        return (
          <Tooltip key={mode}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                aria-pressed={activeMode === mode}
                onClick={(event) => onToggle(mode, backgroundClick(event))}
                {...middleClickProps(() => onToggle(mode, { background: true }))}
                className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground aria-pressed:bg-sidebar-accent aria-pressed:text-sidebar-accent-foreground"
              >
                <Icon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
              {label}
              {shortcut && <Kbd>{shortcut}</Kbd>}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
