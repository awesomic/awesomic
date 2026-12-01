import { LogOut, MoreHorizontal, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ChatDetail } from "../../api/chat-v1-types";
import { addChatMembers, type ChatPerson, getChatMembers, removeChatMember } from "../../api/chats";
import { cn } from "../../lib/utils";
import { useAuthStore } from "../../stores/auth-store";
import { ChatPersonAvatar } from "../project/generation-byline";
import { useMobileViewport } from "../project/recents-mobile/use-mobile-viewport";
import {
  Badge,
  Button,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  SHEET_PANEL_CLASS,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "../ui";
import { chatPersonLabel, filterChatPeople } from "./people-search";
import { useChatPeople } from "./use-chat-people";

// One people row: avatar, name and title, then its trailing controls; the tint marks the hovered row.
const MEMBER_ROW_CLASS =
  "group flex min-h-12 items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/60";

function PersonLines({ person, you }: { person: ChatPerson; you: boolean }) {
  const detail = [person.jobTitle, person.isTalent ? "Talent" : null].filter(Boolean).join(" · ");
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm">
        {chatPersonLabel(person)}
        {you ? <span className="text-muted-foreground"> (you)</span> : null}
      </span>
      {detail ? <span className="block truncate text-xs text-muted-foreground">{detail}</span> : null}
    </span>
  );
}

/**
 * The group's roster. Any member adds people from the group's own team (searchable); the group
 * owner or a team admin removes others; anyone can leave.
 */
export function ChatMembers({
  chat,
  open,
  onOpenChange,
  refresh,
  onLeave,
}: {
  chat: ChatDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  refresh: () => void;
  onLeave: () => void;
}) {
  const mobile = useMobileViewport();
  const [roster, setRoster] = useState<(ChatPerson & { role?: "owner" | "member" })[]>([]);
  const [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const userId = useAuthStore((s) => s.user?.id);
  // The group's own team, which may not be the viewer's current one.
  const team = useChatPeople(open && chat.canManage, chat.id);
  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    void getChatMembers(chat.id).then(
      (r) => setRoster(r.members),
      () => setError("Could not load members"),
    );
  }, [open, chat.id]);
  const change = async (id: string, remove: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (remove) await removeChatMember(chat.id, id);
      else {
        const result = await addChatMembers(chat.id, [id]);
        if (result.notInTeam.length > 0) setError("This person is no longer in the team and was not added.");
      }
      if (id !== userId || !remove) {
        const next = await getChatMembers(chat.id);
        setRoster(next.members);
      }
      refresh();
      if (id === userId && remove) onLeave();
    } catch {
      setError("Could not update members");
    } finally {
      setBusy(false);
    }
  };
  const needle = query.trim();
  const addable = useMemo(
    () =>
      filterChatPeople(
        team.people.filter((p) => !roster.some((member) => member.id === p.id)),
        needle,
      ),
    [team.people, roster, needle],
  );
  const body = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-4 pb-4">
        {error && (
          <p role="alert" className="pb-2 text-sm text-destructive">
            {error}
          </p>
        )}
        {chat.canManage ? (
          <InputGroup className="mb-2 h-9!">
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Add people by name"
              placeholder="Add people by name, email or role"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
        ) : null}
        <ul className="-mx-2 flex flex-col">
          {roster.map((p) => (
            <li key={p.id} className={MEMBER_ROW_CLASS}>
              <ChatPersonAvatar name={chatPersonLabel(p)} avatarUrl={p.avatarUrl} className="size-7!" />
              <PersonLines person={p} you={p.id === userId} />
              <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                {p.role === "owner" ? "Owner" : "Member"}
              </Badge>
              {chat.canModerate && p.id !== userId ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      aria-label={`Actions for ${p.name ?? "member"}`}
                      className="size-7! opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
                    >
                      <MoreHorizontal />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      variant="destructive"
                      className="whitespace-nowrap"
                      onSelect={() => void change(p.id, true)}
                    >
                      Remove from group
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : chat.canModerate ? (
                // Keeps every role badge in one column when only some rows have a menu.
                <span aria-hidden="true" className="size-7 shrink-0" />
              ) : null}
            </li>
          ))}
        </ul>
        {chat.canManage && team.state === "error" ? (
          <p role="alert" className="flex items-center gap-2 pt-3 text-sm text-muted-foreground">
            Could not load your team.
            <Button size="sm" variant="outline" onClick={team.retry}>
              Try again
            </Button>
          </p>
        ) : null}
        {chat.canManage && team.state === "ready" && (addable.length > 0 || needle) ? (
          <section className="flex flex-col gap-1 pt-3">
            <h3 className="text-xs text-muted-foreground">Add from your team</h3>
            {addable.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No one in the team matches “{needle}”.</p>
            ) : (
              <ul className="-mx-2 flex flex-col">
                {addable.map((p) => (
                  <li key={p.id} className={MEMBER_ROW_CLASS}>
                    <ChatPersonAvatar name={chatPersonLabel(p)} avatarUrl={p.avatarUrl} className="size-7!" />
                    <PersonLines person={p} you={false} />
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void change(p.id, false)}>
                      Add
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
      </div>
      {userId && (
        <div className="border-t px-2 py-2 pb-[calc(0.5rem+var(--app-inset-bottom))]">
          <Button
            disabled={busy}
            variant="ghost"
            className="text-destructive! hover:text-destructive! phone:h-11"
            onClick={() => void change(userId, true)}
          >
            <LogOut />
            Leave group
          </Button>
        </div>
      )}
    </div>
  );
  const title = (
    <>
      Members <span className="font-normal text-muted-foreground">{chat.memberCount}</span>
    </>
  );
  if (mobile)
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[85dvh]">
          <DrawerHeader className="text-left">
            <DrawerTitle>{title}</DrawerTitle>
          </DrawerHeader>
          {body}
        </DrawerContent>
      </Drawer>
    );
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className={cn(SHEET_PANEL_CLASS, "gap-0!")}>
        <SheetHeader className="px-4 pt-4 pb-3">
          <SheetTitle className="text-base font-semibold">{title}</SheetTitle>
        </SheetHeader>
        {body}
      </SheetContent>
    </Sheet>
  );
}
