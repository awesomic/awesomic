import { GlobeIcon, MessageSquarePlusIcon, XIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { rememberLastProject } from "@/lib/last-project";
import { chatViewOfPath, findViewTab, viewTabLabel, viewTabOwners, viewTabTarget } from "../../lib/chat-view-tabs";
import { openNewChatTab } from "../../lib/tab-targets";
import { useChatViewsStore } from "../../stores/chat-views-store";
import { closeChatViews, closeViewTab } from "../../stores/close-chat-tabs";
import { useProjectStore } from "../../stores/project-store";
import { useTabsStore } from "../../stores/tabs-store";
import { NEW_TAB_URL } from "../browser/browser-address";
import { openBrowserUrl } from "../browser/browser-tabs";
import { PlusIcon } from "../icons";
import type { AgentViewPanelMode } from "../task/agent-view-items";
import {
  Button,
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../ui";
import { cn } from "../ui/cn";
import { BrowserLauncherGroups } from "./BrowserLauncherGroups";
import { CloseControl, TAB_ID_ATTR } from "./TabChip";
import { useStripOverflow } from "./use-strip-overflow";
import { ALL_VIEWS, viewTabIcon } from "./view-tab-icon";

/**
 * The inner tabs of a chat's split: one per view the chat has open beside it (Files, Preview, Video
 * Studio…). They are the chat's view tabs, shown together in the split's one pane; the strip above has a
 * single chip for the whole chat. A "+" offers the chat's other views, and closing the last one closes the split.
 */
export function ViewTabBar({ ownerId, paneId, activeTabId }: { ownerId: string; paneId: string; activeTabId: string }) {
  const tabs = useTabsStore((state) => state.tabs);
  const switchPaneTab = useTabsStore((state) => state.switchPaneTab);
  const items = useMemo(() => {
    const owners = viewTabOwners(tabs);
    return tabs.filter((tab) => owners.get(tab.id) === ownerId);
  }, [tabs, ownerId]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const orderKey = items.map((tab) => tab.id).join("|");
  const edges = useStripOverflow(listRef, activeTabId, orderKey);

  return (
    <div className="flex h-10 shrink-0 items-center border-b bg-background px-2" data-testid="view-tab-bar">
      <Tabs value={activeTabId} onValueChange={(id) => switchPaneTab(paneId, id)} className="min-w-0 shrink">
        <TabsList
          ref={listRef}
          variant="line"
          aria-label="Views"
          className={cn(
            "relative h-10 w-max max-w-full justify-start gap-1 overflow-x-auto overflow-y-hidden rounded-none p-0 [scrollbar-width:none]",
            edges.left &&
              edges.right &&
              "[mask-image:linear-gradient(to_right,transparent,black_20px,black_calc(100%-20px),transparent)]",
            edges.left && !edges.right && "[mask-image:linear-gradient(to_right,transparent,black_20px)]",
            !edges.left && edges.right && "[mask-image:linear-gradient(to_left,transparent,black_20px)]",
          )}
        >
          {items.map((tab) => {
            const { mode, label } = viewTabLabel(tab.path);
            const Icon = viewTabIcon(mode);
            const active = tab.id === activeTabId;
            return (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                title={tab.title}
                {...{ [TAB_ID_ATTR]: tab.id }}
                className="relative h-7 not-phone:pointer-coarse:h-10 min-w-0 max-w-40 flex-none gap-1.5 rounded-md border-0 bg-transparent px-2 text-sm font-medium text-foreground/65 shadow-none transition-colors hover:bg-muted/60 hover:text-foreground aria-[selected=true]:bg-muted aria-[selected=true]:text-foreground aria-[selected=true]:shadow-none"
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    void closeViewTab(tab.id);
                  }
                }}
              >
                {Icon && <Icon className="size-3.5 shrink-0" />}
                <span className="truncate">{label}</span>
                <CloseControl label={label} focused={active} nested onClose={() => void closeViewTab(tab.id)} />
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
      <ViewTabLauncher ownerId={ownerId} paneId={paneId} openModes={items.map((tab) => viewTabLabel(tab.path).mode)} />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close split view"
            onClick={() => void closeChatViews(ownerId)}
            className="ml-auto shrink-0 text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Close split view</TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * The inner "+": this chat's views to open as another tab of the split, a web address, and a new chat in
 * the chat's project. A view already open is focused rather than opened twice.
 */
function ViewTabLauncher({ ownerId, paneId, openModes }: { ownerId: string; paneId: string; openModes: string[] }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const entry = useChatViewsStore((state) => state.byTabId[ownerId]);
  const owner = useTabsStore((state) => state.tabs.find((tab) => tab.id === ownerId));
  const projects = useProjectStore((state) => state.projects);
  const setActiveProjectId = useProjectStore((state) => state.setActiveProjectId);
  const projectId = entry?.projectId ?? null;
  const projectName = projectId ? (projects.find((item) => item.id === projectId)?.name ?? null) : null;
  // The chat page offers its own list (it knows which views the chat may open); without it, all of them.
  const views = entry?.views ?? ALL_VIEWS;

  const finish = () => {
    setOpen(false);
    setQuery("");
  };
  const openView = (mode: AgentViewPanelMode) => {
    finish();
    if (entry) {
      entry.open(mode);
      return;
    }
    // The chat's page is not mounted (kept off screen): open the view the same way, from here.
    const chatPath = owner ? chatViewOfPath(owner.path)?.chatPath : null;
    const target = chatPath ? viewTabTarget(chatPath, { mode, filePath: null }, owner?.title ?? null) : null;
    if (!chatPath || !target) return;
    const store = useTabsStore.getState();
    // A view the chat already has is shown, not opened a second time.
    const existing = findViewTab(store.tabs, chatPath, target.path);
    if (existing) store.switchPaneTab(paneId, existing.id);
    else store.openTabBeside(target, ownerId, { replacePaneId: paneId, focus: true });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Open a view"
          className={cn("ml-1 shrink-0 text-muted-foreground", open && "bg-muted text-foreground")}
        >
          <PlusIcon className={cn("size-4 transition-transform duration-200", open && "rotate-45")} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-72 overflow-hidden p-0">
        <Command loop>
          <CommandInput
            placeholder={projectId ? "Search, or type a web address…" : "Search views…"}
            value={query}
            onValueChange={setQuery}
          />
          <CommandList className="max-h-96">
            <BrowserLauncherGroups
              query={query}
              projectId={projectId}
              placement="top"
              onOpenUrl={(url) => {
                finish();
                if (projectId) openBrowserUrl(projectId, url);
              }}
            />
            <CommandGroup heading={projectName ? "This project" : "This chat"}>
              {views.map(({ mode, label, icon: Icon }) => (
                <CommandItem key={mode} value={`view ${label}`} onSelect={() => openView(mode)}>
                  <Icon />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {openModes.includes(mode) && <span className="shrink-0 text-xs text-muted-foreground">Open</span>}
                </CommandItem>
              ))}
              {projectId && (
                <CommandItem
                  value={`new browser tab web`}
                  onSelect={() => {
                    finish();
                    openBrowserUrl(projectId, NEW_TAB_URL);
                  }}
                >
                  <GlobeIcon />
                  <span className="min-w-0 flex-1 truncate">New browser tab</span>
                </CommandItem>
              )}
            </CommandGroup>
            {projectId && projectName && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem
                    value={`new chat in ${projectName}`}
                    onSelect={() => {
                      finish();
                      setActiveProjectId(projectId);
                      rememberLastProject(projectId);
                      openNewChatTab((tab) => useTabsStore.getState().openTab(tab));
                    }}
                  >
                    <MessageSquarePlusIcon />
                    <span className="min-w-0 flex-1 truncate">New chat in this project</span>
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
