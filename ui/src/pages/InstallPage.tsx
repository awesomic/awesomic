import { type FormEvent, useEffect, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { installApi } from "@/api/auth";
import { AuthScene } from "@/components/auth/AuthScene";
import { Button, Field, FieldLabel, Input } from "@/components/ui";
import { useInstallRequired } from "@/lib/install-state";
import { HOME_PATH } from "@/lib/new-task-draft";
import { useAuthStore } from "@/stores/auth-store";

/** The setup link carries the code in the fragment (`/install#code=…`), so no server log ever sees it. */
export function readSetupCodeFromHash(hash: string): string {
  return new URLSearchParams(hash.replace(/^#/, "")).get("code")?.trim() ?? "";
}

/** First run: the owner creates the Studio's first account with the one-time setup code. */
export function InstallPage() {
  const required = useInstallRequired();
  const location = useLocation();
  const navigate = useNavigate();
  const [linkCode] = useState(() => readSetupCodeFromHash(location.hash));
  const [setupCode, setSetupCode] = useState(linkCode);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Drop the code from the address bar once read, so it is not left in history or a shared screenshot.
  useEffect(() => {
    if (linkCode) window.history.replaceState(null, "", location.pathname);
  }, [linkCode, location.pathname]);

  if (required === false) return <Navigate to="/login" replace />;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const session = await installApi({ setupCode, name, email, password });
      useAuthStore.getState().adoptVerifiedSession(session.user, session.token);
      navigate(HOME_PATH, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Setup failed. Try again.");
      setSubmitting(false);
    }
  }

  return (
    <AuthScene heading="Set up Awesomic" description="Create the owner account for this Awesomic.">
      <form className="flex flex-col gap-4" onSubmit={handleSubmit} data-testid="install-form">
        <Field>
          <FieldLabel htmlFor="install-name">Name</FieldLabel>
          <Input id="install-name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="install-email">Email</FieldLabel>
          <Input
            id="install-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="install-password">Password</FieldLabel>
          <Input
            id="install-password"
            type="password"
            autoComplete="new-password"
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {linkCode ? null : (
          <Field>
            <FieldLabel htmlFor="install-code">Setup code</FieldLabel>
            <Input
              id="install-code"
              autoComplete="one-time-code"
              placeholder="XXXX-XXXX-XXXX"
              value={setupCode}
              onChange={(e) => setSetupCode(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Find it in the output of <code>./awesomic setup</code> on the machine running Awesomic.
            </p>
          </Field>
        )}
        {error ? (
          <p role="alert" className="text-center text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <Button type="submit" size="lg" disabled={submitting || required !== true}>
          {submitting ? "Setting up…" : "Create owner account"}
        </Button>
      </form>
    </AuthScene>
  );
}
