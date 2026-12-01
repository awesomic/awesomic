import { useCallback, useEffect, useState } from "react";
import { type ChatPerson, listChatPeople, listGroupPeople } from "../../api/chats";
import type { PeopleLoadState } from "./PeoplePicker";

/**
 * A team address book, loaded while `enabled` (a picker is open) and on retry: the viewer's
 * current team for a new chat, or the group's own team when `groupId` is given.
 */
export function useChatPeople(
  enabled: boolean,
  groupId?: string,
): {
  people: ChatPerson[];
  state: PeopleLoadState;
  retry: () => void;
} {
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [state, setState] = useState<PeopleLoadState>("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setState("loading");
    // `attempt` re-runs the load when the person taps "Try again".
    void attempt;
    (groupId ? listGroupPeople(groupId) : listChatPeople()).then(
      (rows) => {
        if (!current) return;
        setPeople(rows);
        setState("ready");
      },
      () => {
        if (current) setState("error");
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, attempt, groupId]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { people, state, retry };
}
