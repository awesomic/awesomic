import { defaultFilter } from "cmdk";
import { Loader2 } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import type { ChatPerson } from "../../api/chats";
import { ChatPersonAvatar } from "../project/generation-byline";
import { type SidebarPeople, useOpenDm, useSidebarPeople } from "../project/sidebar-people-results";
import { Button, Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../ui";
import { chatPersonLabel } from "./people-search";

export const PEOPLE_ROW = "teammate";

/**
 * The `filter` of a cmdk list that shows People: its own scoring for every row, except that a teammate the
 * address book already matched (accents folded, words in any order) keeps a small positive score, so cmdk's
 * ordered-letters match never hides them again.
 */
export const peopleAwareFilter: NonNullable<ComponentProps<typeof Command>["filter"]> = (value, search, keywords) => {
  const score = defaultFilter(value, search, keywords);
  return keywords?.includes(PEOPLE_ROW) ? Math.max(score, 0.01) : score;
};

/**
 * The "People" group of a command list: one row per teammate; picking one opens the direct chat with them
 * (the existing one, or a new one) and then calls `onOpened`. `openChat` lets a list open it its own way
 * (the tab launcher opens a tab). It runs when the person is picked and returns what to do once the chat is ready, so keys held at the pick are not lost while the chat loads; without it the chat opens in the current place. The group stays mounted
 * even with no rows, so an open that is still in flight is not lost when the list changes under it.
 */
export function PeopleCommandGroup({
  people,
  state,
  retry,
  onOpened,
  openChat,
}: SidebarPeople & {
  onOpened: () => void;
  openChat?: (person: ChatPerson) => (chatId: string) => void;
}) {
  const { openingId, open } = useOpenDm(onOpened, openChat);
  if (state === "error")
    return (
      <CommandGroup heading="People" forceMount>
        {/* A plain button, not a cmdk item: an item would take the default highlight and Enter would retry. */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full justify-start"
          onClick={retry}
          // cmdk's Enter would otherwise run the highlighted row instead of this button.
          onKeyDown={(event) => event.stopPropagation()}
        >
          Couldn’t load people. Try again
        </Button>
      </CommandGroup>
    );
  if (people.length === 0) return null;
  return (
    <CommandGroup heading="People">
      {people.map((person) => {
        const label = chatPersonLabel(person);
        return (
          <CommandItem
            key={person.id}
            // Name, title and email lead so cmdk ranks the row like any other; the id keeps two look-alikes apart.
            value={[label, person.jobTitle, person.email, person.id].filter(Boolean).join(" ")}
            keywords={[PEOPLE_ROW]}
            disabled={openingId !== null}
            aria-busy={openingId === person.id}
            onSelect={() => void open(person)}
          >
            {openingId === person.id ? (
              <Loader2 className="size-5! shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <ChatPersonAvatar name={label} avatarUrl={person.avatarUrl} />
            )}
            <span className="min-w-0 truncate">{label}</span>
            {person.jobTitle && <span className="truncate text-xs text-muted-foreground">{person.jobTitle}</span>}
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}

/**
 * The command palette: the search box, the caller's own groups, the People group and the "nothing found" line.
 * It owns the typed text, so the matching teammates are worked out in the same render as the text cmdk searches,
 * and their rows are registered before cmdk picks the highlighted row, which is what lets Enter open them.
 */
export function PaletteCommand({
  enabled,
  onOpened,
  placeholder,
  empty,
  children,
}: {
  enabled: boolean;
  onOpened: () => void;
  placeholder: string;
  empty: ReactNode;
  children: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const peopleSearch = useSidebarPeople(query, enabled);
  return (
    <Command filter={peopleAwareFilter}>
      <CommandInput placeholder={placeholder} value={query} onValueChange={setQuery} />
      <CommandList>
        {children}
        <PeopleCommandGroup {...peopleSearch} onOpened={onOpened} />
        {peopleSearch.state === "ready" && <CommandEmpty>{empty}</CommandEmpty>}
      </CommandList>
    </Command>
  );
}
