import { useCallback, useEffect, useRef, useState } from "react";
import { type AccountDeletionPreview, createAccountDeletionPreviewApi } from "@/api/auth";
import { TrashIcon } from "@/components/icons";
import { Button, Field, FieldError, FieldLabel, Input } from "@/components/ui";
import { useAuthStore } from "@/stores/auth-store";
import { deletedLines } from "./account-deletion-lines";

interface AccountDeletionPageProps {
  onCancel: () => void;
  onBusyChange?: (busy: boolean) => void;
}

/**
 * Owns its own state on purpose: leaving the step unmounts the page, so the typed password cannot
 * outlive the step in a panel that stays mounted for the life of the route.
 */
export function AccountDeletionPage({ onCancel, onBusyChange }: AccountDeletionPageProps) {
  const deleteAccount = useAuthStore((state) => state.deleteAccount);
  const [preview, setPreview] = useState<AccountDeletionPreview | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPreview = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await createAccountDeletionPreviewApi());
    } catch {
      setError("Couldn't load your deletion preview. Nothing has changed; try again.");
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  async function confirm() {
    if (!preview || !password || busy) return;
    setBusy(true);
    setConfirming(true);
    setError(null);
    try {
      const result = await deleteAccount(preview.previewId, password);
      if (!result.accepted) {
        if (result.failure.freshPreview) {
          setPreview(result.failure.freshPreview);
          setPassword("");
        }
        setError(result.failure.message);
      }
    } catch {
      setError("We couldn't confirm deletion. Try again; if the problem continues, contact support.");
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const blockingMessage = preview && !preview.canConfirm ? preview.blockingMessage : null;
  const teamProjectCount = preview?.staysWithYourTeam.projects.length ?? 0;
  const summary = preview ? deletedLines(preview.deletedForever) : [];

  // Only the confirm request is irreversible. Loading the preview must stay escapable — on the
  // mobile route the back control is the sole exit.
  useEffect(() => {
    onBusyChange?.(confirming);
    return () => onBusyChange?.(false);
  }, [confirming, onBusyChange]);

  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  return (
    <section ref={rootRef} tabIndex={-1} className="style-mira outline-none" aria-label="Delete account">
      {busy && !preview && (
        <p aria-live="polite" className="text-xs leading-5 text-muted-foreground phone:text-sm">
          Loading deletion preview…
        </p>
      )}

      {preview && (
        <div className="space-y-5">
          <p className="text-xs leading-5 text-destructive phone:text-sm">
            Deleting your account is permanent. Everything under "Deleted forever" is gone for good — not recoverable by
            you or by support.
          </p>
          <section>
            <p className="text-sm font-medium text-foreground phone:text-base">Deleted forever</p>
            {summary.length ? (
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs leading-5 text-muted-foreground phone:text-sm">
                {summary.map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: The public deletion preview intentionally omits IDs.
                  <li key={`${line}-${index}`}>{line}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
                No personal projects or files to delete.
              </p>
            )}
          </section>

          <section>
            <p className="text-sm font-medium text-foreground phone:text-base">
              Stays with your team{teamProjectCount > 0 && ` (${teamProjectCount})`}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
              {teamProjectCount > 0 && `${preview.staysWithYourTeam.explanation} `}
              Comments and messages you left on your team's work stay, shown as "Former teammate".
            </p>
          </section>

          {blockingMessage && (
            <p role="alert" className="text-xs leading-5 text-destructive phone:text-sm">
              {blockingMessage}
            </p>
          )}

          <Field data-invalid={Boolean(error) || undefined}>
            <FieldLabel htmlFor="account-deletion-password">Current password</FieldLabel>
            <Input
              id="account-deletion-password"
              type="password"
              autoComplete="current-password"
              aria-invalid={Boolean(error) || undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {error && <FieldError>{error}</FieldError>}
          </Field>
        </div>
      )}

      {!preview && error && (
        <div className="space-y-3">
          <FieldError>{error}</FieldError>
          <Button type="button" variant="outline" onClick={() => void loadPreview()}>
            Try again
          </Button>
        </div>
      )}

      <div className="mt-6 flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={confirming} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={!preview?.canConfirm || !password || busy}
          onClick={() => void confirm()}
        >
          <TrashIcon />
          {busy ? "Confirming…" : "Delete account"}
        </Button>
      </div>
    </section>
  );
}
