import { useId } from "react";
import { Field, FieldDescription, FieldLabel, Input } from "@/components/ui";
import { toKeychainName } from "@/lib/keychain-known-prefixes";

export interface KeychainLoginDraft {
  label: string;
  username: string;
  password: string;
  siteUrl: string;
}

/** Room for the `_USERNAME` / `_PASSWORD` suffix inside the 64-character name limit. */
const LOGIN_BASE_MAX = 55;

/** `Stripe dashboard` → `STRIPE_DASHBOARD_USERNAME` + `STRIPE_DASHBOARD_PASSWORD`; null when the label has no letters. */
export function loginEntryNames(label: string): { username: string; password: string } | null {
  const base = toKeychainName(label).slice(0, LOGIN_BASE_MAX).replace(/_+$/, "");
  if (!base) return null;
  return { username: `${base}_USERNAME`, password: `${base}_PASSWORD` };
}

/** The login half of the add sheet: saved as two readable keys the agent's sign-in script reads. */
export function KeychainLoginFields({
  draft,
  disabled,
  onChange,
}: {
  draft: KeychainLoginDraft;
  disabled: boolean;
  onChange: (draft: KeychainLoginDraft) => void;
}) {
  const ids = { label: useId(), username: useId(), password: useId(), siteUrl: useId() };
  const names = loginEntryNames(draft.label);
  // onInput next to onChange: React's onChange never fires for text inputs under linkedom.
  const bind = (key: keyof KeychainLoginDraft) => ({
    value: draft[key],
    disabled,
    onChange: (event: { target: { value: string } }) => onChange({ ...draft, [key]: event.target.value }),
    onInput: (event: { currentTarget: { value: string } }) => onChange({ ...draft, [key]: event.currentTarget.value }),
  });

  return (
    <div className="space-y-4">
      <Field>
        <FieldLabel htmlFor={ids.label}>Label</FieldLabel>
        <Input id={ids.label} autoFocus placeholder="Stripe dashboard" autoComplete="off" {...bind("label")} />
        {names ? (
          <FieldDescription className="font-mono">
            {names.username} · {names.password}
          </FieldDescription>
        ) : null}
      </Field>
      <Field>
        <FieldLabel htmlFor={ids.username}>Username</FieldLabel>
        <Input id={ids.username} autoComplete="off" spellCheck={false} {...bind("username")} />
      </Field>
      <Field>
        <FieldLabel htmlFor={ids.password}>Password</FieldLabel>
        <Input id={ids.password} type="password" autoComplete="new-password" {...bind("password")} />
      </Field>
      <Field>
        <FieldLabel htmlFor={ids.siteUrl}>Site URL</FieldLabel>
        <Input id={ids.siteUrl} type="url" placeholder="https://dashboard.example.com" {...bind("siteUrl")} />
      </Field>
    </div>
  );
}
