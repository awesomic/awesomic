import { type ReactNode, useId } from "react";
import { Checkbox, Field, FieldLabel } from "@/components/ui";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";
import { cn } from "@/lib/utils";

export const TERMS_OF_SERVICE_URL = instanceUiDefaults.termsOfServiceUrl;
export const PRIVACY_POLICY_URL = instanceUiDefaults.privacyPolicyUrl;

const LEGAL_LINK_CLASS =
  "font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground";

/** A legal document's name, linked when this instance publishes it. */
function LegalLink({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={LEGAL_LINK_CLASS}>
      {children}
    </a>
  );
}

/**
 * The required "I agree to the Terms of Service" box the iOS app shows above
 * Create account (App Review 1.2). Signing in to an existing account shows only
 * the TermsNotice line, not this box. The link opens in Safari through
 * the shell's external-link policy.
 */
export function TermsConsentField({
  checked,
  onCheckedChange,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    // The whole row is the 44px tap target; the link inside stays its own target.
    <Field orientation="horizontal" className="!min-h-11 !items-center !gap-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-required="true"
        // A solid, foreground-colored box so the required tick reads on the sign-in glass card.
        className="size-5 rounded-md border-2 border-foreground/70 bg-background"
      />
      <FieldLabel htmlFor={id} className="!text-sm !font-normal leading-5 text-foreground">
        <span>
          I agree to the <LegalLink href={TERMS_OF_SERVICE_URL}>Terms of Service</LegalLink>
        </span>
      </FieldLabel>
    </Field>
  );
}

/** The passive line under Create account (web) or Sign in (iOS app), with both documents linked. */
export function TermsNotice({
  action = "creating an account",
  className,
}: {
  action?: "creating an account" | "signing in";
  className?: string;
}) {
  if (!TERMS_OF_SERVICE_URL && !PRIVACY_POLICY_URL) return null;
  return (
    <p className={cn("text-center text-xs leading-5 text-muted-foreground", className)}>
      By {action}, you agree to Awesomic's <LegalLink href={TERMS_OF_SERVICE_URL}>Terms of Service</LegalLink> and{" "}
      <LegalLink href={PRIVACY_POLICY_URL}>Privacy Policy</LegalLink>.
    </p>
  );
}
