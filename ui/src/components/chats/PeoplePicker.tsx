import { X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { displayEmail } from "@/lib/display-email";
import type { ChatPerson } from "../../api/chats";
import { ChatPersonAvatar } from "../project/generation-byline";
import {
  Badge,
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Skeleton,
} from "../ui";
import { chatPersonLabel, filterChatPeople } from "./people-search";

export type PeopleLoadState = "loading" | "error" | "ready";

function personDetail(person: ChatPerson): string | null {
  return [person.jobTitle, person.isTalent ? "Talent" : null].filter(Boolean).join(" · ") || displayEmail(person.email);
}

/**
 * Searchable list of teammates for starting a chat. `single` picks one person on Enter or click;
 * `multiple` toggles people, shows them as removable chips above the search, and Backspace in an
 * empty search removes the last one.
 */
export function PeoplePicker({
  people,
  state,
  onRetry,
  mode,
  selectedIds = [],
  onSelect,
  onRemove,
  disabled = false,
  autoFocus = true,
}: {
  people: readonly ChatPerson[];
  state: PeopleLoadState;
  onRetry: () => void;
  mode: "single" | "multiple";
  selectedIds?: readonly string[];
  onSelect: (person: ChatPerson) => void;
  onRemove?: (personId: string) => void;
  disabled?: boolean;
  /** Off when another field (a group name) takes focus first. */
  autoFocus?: boolean;
}) {
  const [query, setQuery] = useState("");
  const visible = useMemo(() => filterChatPeople(people, query), [people, query]);
  const selected = useMemo(
    () => selectedIds.flatMap((id) => people.find((person) => person.id === id) ?? []),
    [people, selectedIds],
  );
  // One row of chips that scrolls sideways; a newly added person scrolls into view at the end.
  const chipsRef = useRef<HTMLUListElement>(null);
  const selectedCount = selected.length;
  useEffect(() => {
    if (selectedCount > 0) chipsRef.current?.scrollTo({ left: chipsRef.current.scrollWidth });
  }, [selectedCount]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const last = selected.at(-1);
    if (event.key === "Backspace" && !query && last && onRemove) onRemove(last.id);
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2">
      {mode === "multiple" && selected.length > 0 ? (
        <ul
          ref={chipsRef}
          aria-label="Selected people"
          className="no-scrollbar flex gap-1.5 overflow-x-auto overscroll-x-contain py-0.5"
        >
          {selected.map((person) => (
            <li key={person.id} className="shrink-0">
              <Badge variant="secondary" className="gap-1.5 pr-0.5">
                <ChatPersonAvatar name={chatPersonLabel(person)} avatarUrl={person.avatarUrl} className="!size-4" />
                {chatPersonLabel(person)}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${chatPersonLabel(person)}`}
                  disabled={disabled}
                  onClick={() => onRemove?.(person.id)}
                >
                  <X />
                </Button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <Command
        shouldFilter={false}
        loop
        label="People"
        className="overflow-visible rounded-none! bg-transparent p-0! [&_[data-slot=command-input-wrapper]]:p-0!"
      >
        <CommandInput
          autoFocus={autoFocus}
          value={query}
          onValueChange={setQuery}
          onKeyDown={onKeyDown}
          placeholder="Search by name, email or role"
          aria-label="Search people"
        />
        <CommandList className="mt-1.5 phone:max-h-56!">
          {state === "loading" ? (
            <div className="flex flex-col gap-1 p-1">
              {[0, 1, 2, 3].map((row) => (
                <div key={row} className="flex items-center gap-3 px-2.5 py-1.5">
                  <Skeleton className="size-7 rounded-full" />
                  <Skeleton className="h-3 flex-1" />
                </div>
              ))}
            </div>
          ) : state === "error" ? (
            <div role="alert" className="flex flex-col items-center gap-2 px-4 py-6 text-center text-sm">
              <span className="text-muted-foreground">Could not load your team.</span>
              <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <CommandEmpty>
                {people.length === 0 ? "No one else is in your team yet." : `No one matches “${query.trim()}”.`}
              </CommandEmpty>
              <CommandGroup className="p-0!">
                {visible.map((person) => {
                  const checked = selectedIds.includes(person.id);
                  return (
                    <CommandItem
                      key={person.id}
                      value={person.id}
                      disabled={disabled}
                      onSelect={() => onSelect(person)}
                      {...(mode === "multiple" ? { "data-checked": checked, "aria-checked": checked } : {})}
                      className="min-h-11 gap-3"
                    >
                      <ChatPersonAvatar
                        name={chatPersonLabel(person)}
                        avatarUrl={person.avatarUrl}
                        className="!size-7"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm text-foreground">{chatPersonLabel(person)}</span>
                        {personDetail(person) ? (
                          <span className="truncate text-xs text-muted-foreground">{personDetail(person)}</span>
                        ) : null}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          )}
        </CommandList>
      </Command>
    </div>
  );
}
