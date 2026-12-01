import { useCallback, useEffect, useState } from "react";
import { listChatProjects } from "../../api/chats";

type ConnectableProjects =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; projects: { id: string; name: string }[] };

/**
 * The projects a group's picker offers, read from the group itself so a group from another team
 * lists its own team's projects. Loads each time the picker opens; a failed load is its own state
 * with a retry, never an empty list. An answer for an earlier chat or opening is dropped.
 */
export function useConnectableProjects(chatId: string, open: boolean) {
  const [state, setState] = useState<{ key: string; value: ConnectableProjects } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${chatId}:${attempt}`;
  useEffect(() => {
    // Closing forgets the answer, so a reopened picker starts at loading, never at the old list.
    if (!open) {
      setState(null);
      return;
    }
    let live = true;
    setState({ key, value: { status: "loading" } });
    listChatProjects(chatId).then(
      ({ projects }) => {
        if (live) setState({ key, value: { status: "ready", projects } });
      },
      () => {
        if (live) setState({ key, value: { status: "failed" } });
      },
    );
    return () => {
      live = false;
    };
  }, [chatId, open, key]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const list: ConnectableProjects = state?.key === key ? state.value : { status: "loading" };
  return { list, retry };
}
