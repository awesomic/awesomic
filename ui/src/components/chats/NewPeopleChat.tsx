import { MessageCircle, Plus, Users } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { newChatNavigation } from "../../lib/new-chat-destination";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SidebarMenuButton,
  useCloseSidebarForNavigation,
} from "../ui";
import { cn } from "../ui/cn";
import { CyclingAgentIcon } from "./CyclingAgentIcon";
import { NewGroupDialog, NewMessageDialog } from "./NewChatDialogs";

/**
 * Starts a conversation: a direct chat, a group chat (people only, or people with an agent), or a
 * chat with an agent, which is a new task. `button` is a labelled "New chat" for a page header;
 * `menu-item` is the same entry drawn as a sidebar row, identical to "New task" above it.
 */
export function NewPeopleChat({
  triggerClassName,
  triggerVariant = "ghost",
  variant = "button",
}: {
  triggerClassName?: string;
  /** How the labelled `button` looks: a page header's plain button, or the outlined one that sits beside filter tabs. */
  triggerVariant?: "ghost" | "outline";
  variant?: "button" | "menu-item";
} = {}) {
  const navigate = useNavigate();
  const closeSidebar = useCloseSidebarForNavigation();
  const [mode, setMode] = useState<"group" | "dm" | null>(null);
  const close = (open: boolean) => {
    if (!open) setMode(null);
  };
  // A chat with an agent is a task: it opens the New task prompt.
  const newTask = () => {
    navigate(...newChatNavigation(window.location.pathname, window.location.search));
    closeSidebar();
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {variant === "menu-item" ? (
            // Same row as "New task": no tooltip wrapper, which would swallow the menu trigger's props.
            <SidebarMenuButton className="[&>svg]:size-3.5">
              <Plus />
              <span className="truncate group-data-[collapsible=icon]:hidden">New chat</span>
            </SidebarMenuButton>
          ) : (
            <Button variant={triggerVariant} className={cn("justify-start", triggerClassName)}>
              <Plus />
              New chat
            </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={newTask}>
            <CyclingAgentIcon />
            Chat with agent
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setMode("dm")}>
            <MessageCircle />
            Write direct message
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setMode("group")}>
            <Users />
            Create group chat
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <NewGroupDialog open={mode === "group"} onOpenChange={close} />
      <NewMessageDialog open={mode === "dm"} onOpenChange={close} />
    </>
  );
}
