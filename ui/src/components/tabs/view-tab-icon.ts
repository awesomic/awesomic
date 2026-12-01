import type { LucideIcon } from "lucide-react";
import { type AgentViewPanelMode, resolveAgentViewPanelItems } from "../task/agent-view-items";

/** Every view a chat's split can hold, for the "+" of the split and as the lookup for an inner tab's icon. */
export const ALL_VIEWS = resolveAgentViewPanelItems({
  showApp: true,
  showServer: true,
  showVideo: true,
  showSettings: true,
});

const ICONS = new Map<string, LucideIcon>(ALL_VIEWS.map((item) => [item.mode, item.icon]));

/** The icon a view wears wherever it is a tab: in the split's own row and as the second half of its chat's chip. */
export function viewTabIcon(mode: AgentViewPanelMode | string): LucideIcon | undefined {
  return ICONS.get(mode);
}
