import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import { useWelcomePending } from "./use-new-task-welcome";

/**
 * Every sign-in path (email, email verification, Marketplace social and silent
 * sign-in, "/", the Marketplace "/tasks" link) lands on My Tasks or Recents, but
 * the welcome lives on /new. Send an account that still owes the welcome there so
 * it opens on first entry; once answered, the landing renders as usual. Direct
 * links to anything else are left alone.
 */
export function WelcomeLanding({ children }: { children: ReactNode }) {
  const pending = useWelcomePending();
  const { search } = useLocation();
  if (pending && !new URLSearchParams(search).has("prompt")) return <Navigate to={EXPLORE_PATH} replace />;
  return children;
}
