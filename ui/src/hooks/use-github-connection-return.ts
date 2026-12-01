import { useEffect } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  readGithubConnectionOutcome,
  takeGithubConnectReturnPath,
  withoutGithubConnectionOutcome,
} from "@/lib/github-connection-return";

/** One id, so a re-run effect (Strict Mode) updates the same toast instead of stacking a second. */
const GITHUB_RETURN_TOAST_ID = "github-connection-return";

// The history entry a successful connection is being sent back from. Every other
// instance of this hook on that entry (a sibling mounted now or later, or Strict
// Mode's second run) leaves the outcome alone: answering it there would replace
// the navigation back with this page.
let resumingFromKey: string | null = null;

/**
 * On the page GitHub sent the person back to: say how the connection went,
 * once, and clear the outcome from the URL so a reload or a shared link does
 * not repeat it. `onReturn` lets the page reopen the GitHub drawer, which then
 * loads the fresh connection.
 *
 * A first connection can end on the App's Setup URL instead (after GitHub's
 * repository picker). Then the person goes back to the page they started on,
 * which answers the outcome itself.
 */
export function useGithubConnectionReturn(onReturn: () => void): void {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname, key } = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const outcome = readGithubConnectionOutcome(searchParams);
    if (!outcome) return;
    if (resumingFromKey === key) return;
    resumingFromKey = null;
    // Read once and cleared either way: a failed connection stays on this page.
    const resumeTo = takeGithubConnectReturnPath(pathname);
    if (resumeTo && outcome.kind === "connected") {
      resumingFromKey = key;
      navigate(resumeTo, { replace: true });
      return;
    }
    if (outcome.kind === "connected") toast.success("GitHub connected", { id: GITHUB_RETURN_TOAST_ID });
    else toast.error(outcome.message, { id: GITHUB_RETURN_TOAST_ID });
    setSearchParams(withoutGithubConnectionOutcome(searchParams), { replace: true });
    onReturn();
  }, [searchParams, setSearchParams, onReturn, pathname, key, navigate]);
}
