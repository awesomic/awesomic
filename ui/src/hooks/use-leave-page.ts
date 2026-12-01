import { useNavigate } from "react-router-dom";
import { HOME_PATH } from "@/lib/new-task-draft";
import { hasStudioBackEntry } from "@/lib/studio-back-navigation";

/**
 * Leaves a full-window page (settings, a profile, a showcase) for wherever the
 * user came from. A cold deep link has no in-app entry to go back to, so it lands
 * on `fallbackPath` (home unless the page has a natural parent) instead of doing
 * nothing.
 */
export function useLeavePage(fallbackPath: string = HOME_PATH): () => void {
  const navigate = useNavigate();
  return () => {
    if (hasStudioBackEntry(window.history.state)) {
      navigate(-1);
      return;
    }
    navigate(fallbackPath, { replace: true, viewTransition: true });
  };
}
