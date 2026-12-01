import type { MouseEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useExploreTalentReturnTo } from "@/components/new-task/use-explore-talent-return-to";
import { readStoredPromptDraft } from "@/components/project/new-chat-draft-helpers";
import { StudioBrandLogo } from "@/components/shell/StudioBrandLogo";
import { Button } from "@/components/ui";
import { LOGIN_PATH, SIGNUP_PATH } from "@/lib/new-task-draft";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import {
  buildSignInPath,
  buildStartCreatingPath,
  SIGN_IN_LABEL,
  START_CREATING_LABEL,
  startCreating,
  stashPendingStartPrompt,
} from "@/lib/signed-out-start";

/**
 * The top bar a visitor who is not signed in sees on Explore: the logo on the left, "Sign in" and
 * "Start creating" on the right, over the photo. They are the page's two ways into an account, so both
 * take whatever the visitor already typed into the composer along — the same trip the composer's own
 * button makes.
 */
export function SignedOutExploreHeader() {
  const navigate = useNavigate();
  // A Match Now link's picks ride along, so the account lands back on them.
  const returnTo = useExploreTalentReturnTo();
  const carryDraft = (authPath: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    // A middle click (`auxclick`) or a modified click opens the link in another tab: the browser does
    // that natively, so the link is left alone, but the draft is stashed first. The new tab's sign-in
    // would otherwise wipe an unowned draft, and the stash is what carries it across.
    if (event.type === "auxclick" || event.button !== 0 || modified) {
      stashPendingStartPrompt(readStoredPromptDraft(null));
      return;
    }
    event.preventDefault();
    startCreating(navigate, readStoredPromptDraft(null), authPath, { returnTo });
  };
  return (
    <header
      data-signed-out-explore-header
      className="absolute inset-x-0 top-0 z-20 pt-[calc(var(--app-inset-top)+0.75rem)] pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]"
    >
      <div className="mx-auto flex w-full max-w-explore items-center justify-between gap-4">
        <Link
          to={EXPLORE_PATH}
          aria-label="Awesomic"
          className="rounded-md focus-visible:ring-2 focus-visible:ring-ring"
        >
          <StudioBrandLogo defaultClassName="h-6" />
        </Link>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline">
            <Link
              to={buildSignInPath(null, { returnTo })}
              onClick={carryDraft(LOGIN_PATH)}
              onAuxClick={carryDraft(LOGIN_PATH)}
              onContextMenu={carryDraft(LOGIN_PATH)}
            >
              {SIGN_IN_LABEL}
            </Link>
          </Button>
          <Button asChild>
            <Link
              to={buildStartCreatingPath(null, SIGNUP_PATH, { returnTo })}
              onClick={carryDraft(SIGNUP_PATH)}
              onAuxClick={carryDraft(SIGNUP_PATH)}
              onContextMenu={carryDraft(SIGNUP_PATH)}
            >
              {START_CREATING_LABEL}
            </Link>
          </Button>
        </div>
      </div>
    </header>
  );
}
