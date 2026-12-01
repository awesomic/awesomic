import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { type StudioUserMatch, searchStudioUsers } from "@/api/admin-talent-links";
import { TALENT_LINKS_KEY } from "@/hooks/use-talent-links";

const SEARCH_DEBOUNCE_MS = 250;
const MIN_SEARCH_LENGTH = 2;
const NO_USERS: StudioUserMatch[] = [];

export type StudioUserSearchStatus = "idle" | "searching" | "ready" | "error";

/** Active Studio users whose email or name contains `search`, debounced; idle below two characters. */
export function useStudioUserSearch(search: string): { status: StudioUserSearchStatus; users: StudioUserMatch[] } {
  const term = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);
  const enabled = term.length >= MIN_SEARCH_LENGTH;
  const results = useQuery({
    queryKey: [...TALENT_LINKS_KEY, "studio-users", term],
    queryFn: ({ signal }) => searchStudioUsers(term, signal),
    enabled,
  });

  if (!enabled) return { status: "idle", users: NO_USERS };
  if (results.status === "pending") return { status: "searching", users: NO_USERS };
  if (results.status === "error") return { status: "error", users: NO_USERS };
  return { status: "ready", users: results.data };
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
