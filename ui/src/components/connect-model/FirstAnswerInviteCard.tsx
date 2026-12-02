import { Check, Copy, Loader2, X } from "lucide-react";
import { type FormEvent, type ReactElement, useEffect, useState } from "react";
import { updateOnboardingFlagApi } from "@/api/onboarding";
import { createInvite, getTeamMembers, type TeamInvite } from "@/api/teams";
import { copyWithToast } from "@/components/shared/copy-toast";
import { Button, Card, Input } from "@/components/ui";
import { type OnboardingFlagStatus, parseOnboardingState, withOnboardingFlag } from "@/lib/onboarding/onboarding-state";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";
import { parseInviteEmails } from "./invite-emails";

/** The team members read for this account in this tab: one read, not one per chat. */
const aloneByUser = new Map<string, Promise<boolean>>();

function readAlone(userId: string): Promise<boolean> {
  let pending = aloneByUser.get(userId);
  if (!pending) {
    pending = getTeamMembers()
      .then(({ members }) => members.length <= 1)
      .catch(() => false);
    aloneByUser.set(userId, pending);
  }
  return pending;
}

/** On a self-hosted Studio: an admin, alone in their team, who hasn't answered the invite card yet. */
function useInviteCardEligible(busy: boolean): boolean {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  // A self-hosted first-run moment only: Awesomic's cloud (`enabled: false`) never shows it.
  const selfHosted = useAwesomicConnectionStore((state) => state.connection?.enabled === true);
  const owes = useAuthStore((state) => {
    const user = state.user;
    return (
      !state.isImpersonating &&
      user?.role === "admin" &&
      user.teamId !== null &&
      user.onboarding !== undefined &&
      user.onboarding.inviteTeam === undefined
    );
  });
  const [alone, setAlone] = useState(false);

  useEffect(() => {
    if (!busy || !owes || !userId || !selfHosted) return;
    let active = true;
    void readAlone(userId).then((value) => active && setAlone(value));
    return () => {
      active = false;
    };
  }, [busy, owes, userId, selfHosted]);

  return selfHosted && owes && alone;
}

async function answer(status: OnboardingFlagStatus): Promise<void> {
  const { user, setUser } = useAuthStore.getState();
  if (!user) return;
  const previous = user.onboarding;
  setUser({
    ...user,
    onboarding: withOnboardingFlag(user.onboarding ?? {}, "inviteTeam", status, new Date().toISOString()),
  });
  try {
    const confirmed = parseOnboardingState((await updateOnboardingFlagApi("inviteTeam", status)).onboarding);
    const current = useAuthStore.getState().user;
    if (confirmed && current?.id === user.id) useAuthStore.getState().setUser({ ...current, onboarding: confirmed });
  } catch {
    const current = useAuthStore.getState().user;
    if (previous && current?.id === user.id) useAuthStore.getState().setUser({ ...current, onboarding: previous });
  }
}

/**
 * A person's own invitation link. A self-hosted Studio admits new accounts by personal link only
 * (a shared join code is refused), and it may have no mail sender, so the link is the sure way in.
 */
function personalInviteUrl(invite: TeamInvite): string | null {
  return invite.token ? `${window.location.origin}/invite/${encodeURIComponent(invite.token)}` : null;
}

/**
 * While the first answer builds, the wait becomes the invite moment: "bring your team?". Shown
 * once per account (onboarding `invite_team`, answered by Invite or Not now), only to an admin
 * who is still alone in their team.
 */
export function FirstAnswerInviteCard({ busy }: { busy: boolean }): ReactElement | null {
  const eligible = useInviteCardEligible(busy);
  const [shown, setShown] = useState(false);
  const [emails, setEmails] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<TeamInvite[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Appears while the answer builds; once shown it stays until answered, even if the build ends.
  useEffect(() => {
    if (eligible && busy) setShown(true);
  }, [eligible, busy]);

  if (!shown || (!eligible && !sent)) return null;

  async function invite(event: FormEvent) {
    event.preventDefault();
    const parsed = parseInviteEmails(emails);
    if (parsed.invalid.length > 0 || parsed.valid.length === 0) {
      setError(
        parsed.invalid.length > 0
          ? `Check ${parsed.invalid.join(", ")}. It doesn't look like an email.`
          : "Add an email, or a few with commas.",
      );
      return;
    }
    setSending(true);
    setError(null);
    const results = await Promise.allSettled(parsed.valid.map((email) => createInvite(email, "member")));
    setSending(false);
    const failed = parsed.valid.filter((_, index) => results[index]?.status === "rejected");
    if (failed.length === parsed.valid.length) {
      setError("Those invites didn't go out. Try again in a moment.");
      return;
    }
    setSent(results.flatMap((result) => (result.status === "fulfilled" ? [result.value.invite] : [])));
    if (failed.length > 0) setError(`Couldn't invite ${failed.join(", ")}. Try them again from Settings → Team.`);
    void answer("done");
  }

  function dismiss() {
    setShown(false);
    if (!sent) void answer("skipped");
  }

  return (
    <Card
      role="complementary"
      aria-label="Invite your team"
      className="fixed inset-x-3 top-16 z-40 gap-3 p-4 shadow-xl sm:top-auto sm:right-6 sm:bottom-28 sm:left-auto sm:w-96"
    >
      <div className="flex items-center gap-2 text-sm">
        {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Check className="size-4" aria-hidden />}
        <span className="font-medium">{busy ? "Building your first answer" : "Your first answer is ready"}</span>
        <Button type="button" variant="ghost" size="icon-xs" className="ml-auto" aria-label="Not now" onClick={dismiss}>
          <X />
        </Button>
      </div>
      <div className="h-px bg-border" />
      {sent ? (
        <div className="grid gap-2">
          <p className="flex items-center gap-2 text-sm" role="status">
            <Check className="size-4" aria-hidden /> Invited. They'll join this workspace.
          </p>
          <ul className="grid gap-1">
            {sent.map((invite) => {
              const url = personalInviteUrl(invite);
              return (
                <li key={invite.id} className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{invite.email}</span>
                  {url ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => void copyWithToast(url, "Invite link copied")}
                    >
                      <Copy /> Copy their link
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
      ) : (
        <form className="grid gap-2" onSubmit={invite}>
          <p className="text-sm font-semibold">While you wait: bring your team?</p>
          <div className="flex gap-2">
            <Input
              type="text"
              inputMode="email"
              autoComplete="off"
              aria-label="Teammates' emails"
              aria-invalid={error ? true : undefined}
              className="h-9"
              placeholder="anna@example.com, max@example.com"
              value={emails}
              disabled={sending}
              onChange={(event) => {
                setEmails(event.target.value);
                setError(null);
              }}
            />
            <Button type="submit" size="sm" className="h-9" disabled={sending || !emails.trim()}>
              {sending ? "Inviting…" : "Invite"}
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">Each gets a personal link to copy.</span>
            <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={dismiss}>
              Not now
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
