import { Button } from "@/components/ui";

/**
 * After a team-link or invite signup that waits for email verification: the account exists and a
 * confirmation link is on its way, so say so instead of dropping the person on an empty sign-in form.
 */
export function SignupCheckInbox({
  email,
  teamName,
  onSignIn,
}: {
  email: string;
  teamName: string;
  onSignIn: () => void;
}) {
  return (
    <div className="py-4 text-center">
      <p className="mb-2 text-lg font-semibold text-emerald-700">Account created</p>
      <p className="text-sm leading-6 text-muted-foreground">
        We sent a confirmation link to <span className="text-foreground">{email}</span>. Click it to finish joining{" "}
        <span className="text-foreground">{teamName}</span>.
      </p>
      <Button type="button" variant="link" className="mt-5 min-h-11" onClick={onSignIn}>
        Go to Sign in
      </Button>
    </div>
  );
}
