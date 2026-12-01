import {
  type AgentViewPanelMode,
  type AgentViewPanelVisibility,
  resolveAgentViewPanelItems,
} from "@/components/task/agent-view-items";
import type { ChatMenuItem } from "@/components/task/chat-menu";

interface MobileChatViewsOptions extends Omit<AgentViewPanelVisibility, "showVideo"> {
  onSelectTab: (mode: AgentViewPanelMode) => void;
}

/**
 * The chat's panels on a phone, as rows of the header's menu. The phone header
 * is one row like the desktop's, and the desktop keeps these on its side rail
 * rather than in the header, so a phone reaches them from "⋯". Each opens as a
 * full-screen panel with its own Back. Video Studio is left off: its editor
 * does not work on a phone yet.
 */
export function mobileChatViewItems({
  onSelectTab,
  showApp,
  showServer,
  showSettings,
}: MobileChatViewsOptions): ChatMenuItem[] {
  return resolveAgentViewPanelItems({ showApp, showServer, showVideo: false, showSettings }).map(
    ({ mode, label, icon }) => ({
      key: mode,
      label,
      icon,
      onSelect: () => onSelectTab(mode),
    }),
  );
}
