import type { ChatPerson } from "../../api/chats";
import { displayEmail } from "../../lib/display-email";

/** The name a person shows under in chat pickers: their name, else their email, else a placeholder. */
export function chatPersonLabel(person: Pick<ChatPerson, "name" | "email">): string {
  return person.name?.trim() || displayEmail(person.email) || "Teammate";
}

/**
 * People whose name, email or job title contains every word of the query, case- and
 * accent-insensitively, keeping the server's order. An empty query keeps everyone.
 */
export function filterChatPeople<T extends Pick<ChatPerson, "name" | "email" | "jobTitle">>(
  people: readonly T[],
  query: string,
): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...people];
  return people.filter((person) => {
    const haystack = fold([person.name, person.email, person.jobTitle].filter(Boolean).join(" "));
    return words.every((word) => haystack.includes(word));
  });
}

function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}
