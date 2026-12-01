import { readStoredPromptDraft } from "@/components/project/new-chat-draft-helpers";
import { readAuthReturnTo } from "@/lib/auth-return-to";
import { normalizeConnectReturnTo } from "@/lib/connect-return-to";
import { buildPostLoginDestination } from "@/lib/new-task-draft";

export function postLoginDestinationForDraft(draft: string | null, params?: URLSearchParams): string {
  const returnTo = params?.get("returnTo");
  const safeConnectReturnTo = normalizeConnectReturnTo(returnTo);
  if (safeConnectReturnTo !== "/") return safeConnectReturnTo;
  const attemptedPath = readAuthReturnTo(params);
  if (attemptedPath) return attemptedPath;
  return buildPostLoginDestination(draft, params);
}

/**
 * The post-login destination, and the draft it carries.
 *
 * A prompt in the URL is the person's own request and is carried as it is. The
 * stored draft is not: it belongs to the account it was written for, so it is
 * read for the account signing in. Carrying it in the URL would hand one
 * account's draft to whoever signs in next.
 *
 * The social sign-in builds its URL before anyone has signed in, so it cannot
 * know whose draft that is: it uses `postLoginDestinationForDraft` and never
 * carries the stored draft.
 */
export function postLoginDestinationForAccount(
  prompt: string | null,
  params: URLSearchParams,
  userId: string | null | undefined,
): string {
  if (prompt?.trim()) return postLoginDestinationForDraft(prompt, params);
  return postLoginDestinationForDraft(readStoredPromptDraft(userId), params);
}

/**
 * Where an email-verification sign-in lands: a connect handoff first (it is a
 * full-page navigation), then the page the visitor was trying to reach, then
 * the ordinary post-login fallback.
 *
 * The fallback is the same one a plain sign-in gets, and it is read for the
 * account that was just verified: a draft written for another account stays
 * with the account that owns it.
 */
export function postVerifyDestinationForDraft(
  connectReturnTo: string | null,
  attemptedPath: string | null,
  userId: string | null | undefined,
): string {
  return connectReturnTo ?? attemptedPath ?? postLoginDestinationForAccount(null, new URLSearchParams(), userId);
}
