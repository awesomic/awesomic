import { Mail } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AUTH_LINK_CLASS } from "@/components/auth/AuthForms";
import { Button } from "@/components/ui";

/** The envelope above "Check your email": this card is a message, not a form. */
export function CheckEmailIcon() {
  return (
    <div className="flex size-14 items-center justify-center rounded-full bg-background text-foreground shadow-sm ring-1 ring-foreground/5">
      <Mail className="size-6" aria-hidden="true" />
    </div>
  );
}

/** The line under "Check your email": the address the link went to, nothing more. */
export function CheckEmailDescription({ email }: { email: string }) {
  return (
    <>
      We sent a sign-up link to <span className="font-medium break-words text-foreground">{email}</span>.
    </>
  );
}

interface CheckEmailNoticeProps {
  /** Back to the sign-up form, still holding what was typed, to fix a mistyped address. */
  onChangeEmail: () => void;
}

/**
 * After sign-up, while the account waits for its email confirmation: the same card for every
 * address, with help folded until asked for.
 */
export function CheckEmailNotice({ onChangeEmail }: CheckEmailNoticeProps) {
  const [helpOpen, setHelpOpen] = useState(false);
  // The help line replaces the button that opened it, so focus moves into it instead of being lost.
  const changeEmailRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (helpOpen) changeEmailRef.current?.focus();
  }, [helpOpen]);

  return (
    <p className="text-center text-sm text-muted-foreground" aria-live="polite">
      {helpOpen ? (
        <>
          Check your spam folder, or{" "}
          <Button ref={changeEmailRef} type="button" variant="link-inline" onClick={onChangeEmail}>
            use a different email
          </Button>
          .
        </>
      ) : (
        <Button type="button" variant="link" size="sm" className={AUTH_LINK_CLASS} onClick={() => setHelpOpen(true)}>
          Didn't get the email?
        </Button>
      )}
    </p>
  );
}
