import { Mail } from "lucide-react";
import { type FormEvent, type ReactElement, useId, useState } from "react";
import { toast } from "sonner";
import { addSignInCredentialsApi } from "@/api/auth";
import { Button, Field, FieldDescription, FieldLabel, Input } from "@/components/ui";
import { useAuthStore } from "@/stores/auth-store";
import { SettingsSectionHeading } from "./SettingsSectionHeading";

const PASSWORD_MIN = 8;

/**
 * The setup link signed the owner in with no email or password. Until they add one, this
 * offers it: one email, one password, and they can sign in from any device. Shown only while
 * the account still has its placeholder address (`emailPlaceholder`); the server allows it once.
 */
export function SignInCredentialsSection(): ReactElement | null {
  const user = useAuthStore((state) => state.user);
  const emailId = useId();
  const passwordId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user?.emailPlaceholder) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (password.length < PASSWORD_MIN) {
      setError(`Use at least ${PASSWORD_MIN} characters for the password.`);
      return;
    }
    setSaving(true);
    try {
      const result = await addSignInCredentialsApi({ email: email.trim(), password });
      const current = useAuthStore.getState().user;
      if (current) useAuthStore.getState().setUser({ ...current, email: result.email, emailPlaceholder: false });
      setPassword("");
      toast.success("Sign-in email added");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That didn't save. Try again in a moment.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section id="sign-in-email" className="scroll-mt-4 space-y-3">
      <SettingsSectionHeading
        icon={Mail}
        title="Add a sign-in email"
        description="Sign in from any device, not only with ./awesomic open. Takes 20 seconds."
      />
      <form className="grid gap-3 rounded-lg border p-3" onSubmit={submit}>
        <Field>
          <FieldLabel htmlFor={emailId}>Email</FieldLabel>
          <Input
            id={emailId}
            type="email"
            autoComplete="email"
            required
            value={email}
            disabled={saving}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={passwordId}>Password</FieldLabel>
          <Input
            id={passwordId}
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN}
            required
            value={password}
            disabled={saving}
            onChange={(event) => setPassword(event.target.value)}
          />
          <FieldDescription>At least {PASSWORD_MIN} characters.</FieldDescription>
        </Field>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <Button type="submit" className="w-fit" disabled={saving || !email.trim() || !password}>
          {saving ? "Saving…" : "Add sign-in email"}
        </Button>
      </form>
    </section>
  );
}
