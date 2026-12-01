import { ChevronDown, FolderOpen, FolderPlus } from "lucide-react";
import { Link } from "react-router-dom";
import type { ChatDetail } from "../../api/chat-v1-types";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui";

/**
 * A group's project in its header: the connected project (open it, or change it when you may), or
 * "Connect project" when there is none. Agents in the group work in this project.
 */
export function GroupProjectChip({
  chat,
  compact,
  onConnect,
}: {
  chat: ChatDetail;
  compact: boolean;
  onConnect: () => void;
}) {
  if (chat.kind !== "group_chat") return null;
  if (!chat.project)
    return chat.canManage ? (
      <Button variant="ghost" className="min-h-11 shrink-0 gap-1.5 px-2" onClick={onConnect}>
        <FolderPlus />
        <span className={compact ? "sr-only" : undefined}>Connect project</span>
      </Button>
    ) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          className="min-h-11 max-w-48 shrink-0 gap-1.5 px-2"
          aria-label={`Project: ${chat.project.name}`}
        >
          <FolderOpen />
          <span className={compact ? "sr-only" : "truncate"}>{chat.project.name}</span>
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem asChild>
          <Link to={`/projects/${chat.project.id}`}>
            <FolderOpen />
            Open project
          </Link>
        </DropdownMenuItem>
        {chat.canModerate ? (
          <DropdownMenuItem onSelect={onConnect}>
            <FolderPlus />
            Change project
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
