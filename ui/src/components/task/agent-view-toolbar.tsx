import { LayoutList, Plus, Puzzle } from "lucide-react";
import type { ReactElement } from "react";
import {
  type AgentViewPanelMode,
  type AgentViewPanelVisibility,
  resolveAgentViewPanelItems,
} from "@/components/task/agent-view-items";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";

/**
 * Under a finger the rail widens to 56px so each of its controls is a 40px tap with a 16px glyph;
 * a mouse keeps the 48px rail of 28px buttons.
 */
const TOUCH_RAIL_CLASS = "pointer-coarse:w-14 pointer-coarse:[&_button]:size-10 pointer-coarse:[&_button_svg]:size-4";

interface AgentViewToolbarProps extends AgentViewPanelVisibility {
  activeTab: AgentV2RouteMode | null;
  onSelectTab: (mode: AgentViewPanelMode) => void;
  onHideSplit: () => void;
  onNewChat: () => void;
  onOpenApps: () => void;
  onViewProjectChats?: () => void;
}

/** Narrow task navigation rail. Desktop only — a phone opens the same views from its chat menu (`mobileChatViewItems`). */
export function AgentViewToolbar({
  activeTab,
  onSelectTab,
  onHideSplit,
  onNewChat,
  onOpenApps,
  onViewProjectChats,
  showApp,
  showServer,
  showVideo,
  showSettings,
}: AgentViewToolbarProps): ReactElement {
  const toggle = (tab: AgentViewPanelMode) => {
    if (activeTab === tab) onHideSplit();
    else onSelectTab(tab);
  };
  const panels = resolveAgentViewPanelItems({ showApp, showServer, showVideo, showSettings });

  return (
    <aside
      aria-label="Task navigation"
      className={cn(
        "flex w-12 shrink-0 flex-col items-center gap-3 border-l border-border pt-4 pb-2 phone:hidden",
        TOUCH_RAIL_CLASS,
      )}
    >
      <button
        type="button"
        onClick={onNewChat}
        aria-label="New chat"
        title="New chat"
        className="-mt-0.5 flex size-7 items-center justify-center rounded-md bg-foreground text-background transition-colors hover:bg-foreground/90"
      >
        <Plus className="size-3.5" />
      </button>
      <div className="flex flex-col items-center gap-1 pt-2.5">
        {/* Chats stays hand-rolled instead of joining `resolveAgentViewPanelItems`:
            it is a split panel here but an exit in the phone's chat menu, so the two
            surfaces cannot share one entry. */}
        {onViewProjectChats && (
          <RailButton label="Chats" active={activeTab === "chats"} onClick={onViewProjectChats}>
            <LayoutList className="size-3.5" />
          </RailButton>
        )}
        {panels.map(({ mode, label, icon: Icon }) => (
          <RailButton key={mode} label={label} active={activeTab === mode} onClick={() => toggle(mode)}>
            <Icon className="size-3.5" />
          </RailButton>
        ))}
        <RailButton label="Apps" onClick={onOpenApps}>
          <Puzzle className="size-3.5" />
        </RailButton>
      </div>
    </aside>
  );
}

function RailButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: ReactElement;
}): ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={active === undefined ? undefined : active}
          onClick={onClick}
          className={cn(
            "flex size-7 flex-none items-center justify-center rounded-md text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            active && "bg-sidebar-accent text-sidebar-accent-foreground",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="left">{label}</TooltipContent>
    </Tooltip>
  );
}
