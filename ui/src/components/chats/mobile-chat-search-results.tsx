import { Loader2 } from "lucide-react";
import { Link } from "react-router-dom";
import type { Row } from "../../api/chat-v1-types";
import { ChatPersonAvatar } from "../project/generation-byline";
import { PeopleRowMark, peopleRowTitle } from "../project/people-recents";
import { type SidebarPeople, useOpenDm } from "../project/sidebar-people-results";
import { peopleRowHref, peopleRowNavigateOptions } from "../recents/chat-row-actions";
import { Button } from "../ui";
import { chatPersonLabel } from "./people-search";

const rowClass = "flex w-full min-w-0 items-center gap-3 py-3 text-left";
const markClass = "flex size-8 shrink-0 items-center justify-center rounded-full bg-muted";

/**
 * The phone Chats screen while searching: who matches, not what was last said — like Slack and Telegram.
 * Matching chats come first as one compact row each (face and name, a tap opens the chat), then teammates
 * without a chat yet (a tap opens a new direct chat with them).
 */
export function MobileChatSearchResults({ rows, people }: { rows: Row[]; people: SidebarPeople }) {
  const { openingId, open } = useOpenDm(() => {});
  return (
    <ul className="flex flex-col">
      {rows.map((row) => (
        <li key={row.id}>
          <Link to={peopleRowHref(row)} {...(peopleRowNavigateOptions(row) ?? {})} className={rowClass}>
            <span className={markClass}>
              <PeopleRowMark row={row} className={row.kind === "dm" ? "!size-8" : "size-4"} />
            </span>
            <span className="min-w-0 flex-1 truncate text-base">{peopleRowTitle(row)}</span>
          </Link>
        </li>
      ))}
      {people.state === "loading" && (
        <li aria-hidden className="flex items-center gap-3 py-3">
          <span className="size-8 shrink-0 rounded-full bg-muted" />
          <span className="h-4 w-32 rounded-md bg-muted" />
        </li>
      )}
      {people.state === "error" && (
        <li>
          <Button variant="list-row" onClick={people.retry}>
            <span className="text-sm text-muted-foreground">Couldn’t load people. Try again</span>
          </Button>
        </li>
      )}
      {people.people.map((person) => {
        const label = chatPersonLabel(person);
        return (
          <li key={person.id}>
            <Button
              variant="list-row"
              aria-label={`Message ${label}`}
              aria-busy={openingId === person.id}
              disabled={openingId !== null}
              onClick={() => void open(person)}
            >
              <span className={markClass}>
                {openingId === person.id ? (
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                ) : (
                  <ChatPersonAvatar name={label} avatarUrl={person.avatarUrl} className="!size-8" />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate text-left">{label}</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
