import { useEffect, useState } from "react";

/**
 * The query the Projects page filters by. The page's own search field owns it — on a phone under the title,
 * on desktop in the toolbar — and filters as you type, like Chats, so it never drives the sidebar's own
 * search; a search submitted from the sidebar still lands in the field.
 */
export function usePhoneProjectsQuery(submittedQuery: string) {
  const [phoneQuery, setPhoneQuery] = useState(submittedQuery);
  useEffect(() => setPhoneQuery(submittedQuery), [submittedQuery]);
  return { phoneQuery, setPhoneQuery, query: phoneQuery };
}
