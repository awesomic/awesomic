import type { Row } from "../../api/chat-v1-types";
import type { ChatPerson } from "../../api/chats";
import { filterChatPeople } from "./people-search";

/** How many teammates the sidebar search lists; typing more narrows the rest down. */
export const SIDEBAR_PEOPLE_LIMIT = 8;

/**
 * The teammates a sidebar search shows: those matching every word of the query, minus anyone already listed
 * elsewhere in the results (`excludeIds`), in the address book's order, at most `SIDEBAR_PEOPLE_LIMIT`. An
 * empty query matches nobody: the People results exist only while searching.
 */
export function selectPeopleMatches<T extends Pick<ChatPerson, "id" | "name" | "email" | "jobTitle">>(
  people: readonly T[],
  query: string,
  { excludeIds = [] }: { excludeIds?: readonly string[] } = {},
): T[] {
  if (!query.trim()) return [];
  const excluded = new Set(excludeIds);
  return filterChatPeople(people, query)
    .filter((person) => !excluded.has(person.id))
    .slice(0, SIDEBAR_PEOPLE_LIMIT);
}

/** The teammates a list of chats already shows as a direct message, so a People result never repeats them. */
export function dmPeerIds(rows: readonly Pick<Row, "kind" | "peer">[]): string[] {
  return rows.flatMap((row) => (row.kind === "dm" && row.peer ? [row.peer.id] : []));
}
