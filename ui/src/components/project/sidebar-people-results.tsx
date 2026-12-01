import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { type ChatPerson, createDm } from "../../api/chats";
import { failureText } from "../chats/failure-text";
import type { PeopleLoadState } from "../chats/PeoplePicker";
import { chatPersonLabel } from "../chats/people-search";
import { selectPeopleMatches } from "../chats/people-search-matches";
import { useChatPeople } from "../chats/use-chat-people";
import { SidebarMenuSubButton, SidebarMenuSubItem } from "../ui";
import { ChatPersonAvatar } from "./generation-byline";

export interface SidebarPeople {
  people: ChatPerson[];
  state: PeopleLoadState;
  retry: () => void;
}

/**
 * The teammates matching a sidebar search. The team address book loads once a search starts (only when
 * `enabled`, i.e. chat is on for the team) and is filtered here on every keystroke; `excludeIds` drops
 * people already shown elsewhere in the results.
 */
export function useSidebarPeople(query: string, enabled: boolean, excludeIds?: readonly string[]): SidebarPeople {
  const searching = enabled && Boolean(query.trim());
  const { people, state, retry } = useChatPeople(searching);
  if (!searching) return { people: [], state: "ready", retry };
  return { people: selectPeopleMatches(people, query, excludeIds ? { excludeIds } : {}), state, retry };
}

/**
 * Opens the direct chat with a teammate — the existing one, or a new one (the server keeps one per pair) —
 * then calls `onOpened` (`openChat` opens it a different way than navigating, e.g. in a tab). One open at a time; `openingId` names the person in flight. A failure shows the
 * server's own reason when it gives one and stays put. When the reader moves elsewhere, or the list closes,
 * before the chat is ready, their newer choice stands and the late answer navigates nowhere.
 */
export function useOpenDm(onOpened: () => void, openChat?: (person: ChatPerson) => (chatId: string) => void) {
  const navigate = useNavigate();
  const location = useLocation();
  // Counts every move: Back to the place a tap started from restores its key, so comparing keys is not enough.
  const moves = useRef(0);
  useEffect(() => {
    if (location.key) moves.current += 1;
  }, [location.key]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const open = async (person: ChatPerson) => {
    if (openingId) return;
    const startedAt = moves.current;
    const openIn = openChat?.(person);
    setOpeningId(person.id);
    try {
      const { chat } = await createDm(person.id);
      if (!mounted.current || moves.current !== startedAt) return;
      if (openIn) openIn(chat.id);
      else navigate(`/chats/${chat.id}`);
      onOpened();
    } catch (caught) {
      toast.error(failureText(caught, "Couldn’t open the chat. Try again."));
    } finally {
      if (mounted.current) setOpeningId(null);
    }
  };
  return { openingId, open };
}

// The sub-button's own look, at the touch heights and text sizes of the other sidebar search rows.
const rowClass =
  "phone:h-11 not-phone:pointer-coarse:h-10 phone:text-sm not-phone:pointer-coarse:text-sm disabled:opacity-60";
const noteClass = "block px-2 py-1 text-xs phone:text-sm not-phone:pointer-coarse:text-sm text-muted-foreground";

/**
 * The "People" part of a sidebar search: one row per matching teammate. A tap opens the direct chat with
 * them — the existing one, or a new one (the server keeps one per pair) — then `onOpened` closes the phone
 * menu like any other sidebar navigation. `heading={false}` drops the "People" label, for rows placed
 * inside a section that already names them (Direct messages).
 */
export function SidebarPeopleResults({
  people,
  state,
  retry,
  onOpened,
  heading = true,
}: SidebarPeople & { onOpened: () => void; heading?: boolean }) {
  const { openingId, open } = useOpenDm(onOpened);
  if (state === "loading")
    return (
      <SidebarMenuSubItem>
        <span aria-hidden className="mx-2 my-1 block h-6 rounded-md bg-muted" />
      </SidebarMenuSubItem>
    );
  if (state === "error")
    return (
      <SidebarMenuSubItem>
        <SidebarMenuSubButton asChild className={`${rowClass} text-muted-foreground`}>
          <button type="button" onClick={retry}>
            Couldn’t load people. Try again
          </button>
        </SidebarMenuSubButton>
      </SidebarMenuSubItem>
    );
  if (people.length === 0) return null;
  return (
    <>
      {heading && (
        <SidebarMenuSubItem>
          <span className={noteClass}>People</span>
        </SidebarMenuSubItem>
      )}
      {people.map((person) => {
        const label = chatPersonLabel(person);
        const opening = openingId === person.id;
        return (
          <SidebarMenuSubItem key={person.id}>
            <SidebarMenuSubButton asChild className={rowClass}>
              <button
                type="button"
                aria-label={`Message ${label}`}
                aria-busy={opening}
                disabled={openingId !== null}
                onClick={() => void open(person)}
              >
                {opening ? (
                  <Loader2 className="size-5! shrink-0 animate-spin text-muted-foreground" />
                ) : (
                  <ChatPersonAvatar name={label} avatarUrl={person.avatarUrl} />
                )}
                <span className="truncate">{label}</span>
                {person.jobTitle && <span className="truncate text-muted-foreground">{person.jobTitle}</span>}
              </button>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
        );
      })}
    </>
  );
}
