import { CircleCheck, CircleX, ShieldAlert } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { isQrCodeGone, submitQrApproval } from "@/api/qr-login";
import { Button, cn, Field, FieldDescription, FieldError, FieldLabel, Input } from "@/components/ui";

export type QrApproveOutcome = "approved" | "denied" | "wrong-number" | "expired";

interface QrApproveFormProps {
  /** The approve code; it never leaves memory. */
  code: string;
  onDone: (outcome: QrApproveOutcome) => void;
}

/**
 * The signed-in device's one decision: type the 2-digit number the other screen
 * shows, then Approve — or Deny. One try: a wrong number blocks the sign-in.
 */
export function QrApproveForm({ code, onDone }: QrApproveFormProps) {
  const inputId = useId();
  const [digits, setDigits] = useState("");
  const [pending, setPending] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(number: string | null) {
    if (pending) return;
    setPending(number === null ? "deny" : "approve");
    setError(null);
    try {
      const result = await submitQrApproval(code, number);
      onDone(number === null ? "denied" : result === "approved" ? "approved" : "wrong-number");
    } catch (caught) {
      if (isQrCodeGone(caught)) {
        onDone("expired");
        return;
      }
      setPending(null);
      setError("Couldn't reach Awesomic. Check your connection and try again.");
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    // This form can render inside Settings' own form (through a portal): keep the submit here.
    event.preventDefault();
    event.stopPropagation();
    if (digits.length === 2) void decide(digits);
  }

  return (
    <form onSubmit={submit} className="flex w-full flex-col gap-4">
      <Field>
        <FieldLabel htmlFor={inputId} className="justify-center !text-sm">
          Number on the other screen
        </FieldLabel>
        <Input
          id={inputId}
          type="text"
          autoFocus
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="one-time-code"
          maxLength={2}
          value={digits}
          disabled={pending !== null}
          onChange={(event) => setDigits(event.target.value.replace(/\D/g, "").slice(0, 2))}
          placeholder="00"
          aria-describedby={error ? `${inputId}-hint ${inputId}-error` : `${inputId}-hint`}
          aria-invalid={Boolean(error)}
          className="!mx-auto !h-16 !w-32 !rounded-2xl !text-center !font-heading !text-4xl !font-semibold !tabular-nums !tracking-[0.3em] placeholder:!text-muted-foreground/40"
        />
        <FieldDescription id={`${inputId}-hint`} className="!text-center">
          You get one try.
        </FieldDescription>
      </Field>
      {error ? (
        <FieldError id={`${inputId}-error`} role="alert" className="text-center">
          {error}
        </FieldError>
      ) : null}
      <div className="flex flex-col gap-2">
        <Button type="submit" size="lg" className="!h-11 w-full" disabled={digits.length !== 2 || pending !== null}>
          {pending === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button
          type="button"
          size="lg"
          variant="outline"
          className="!h-11 w-full"
          disabled={pending !== null}
          onClick={() => void decide(null)}
        >
          {pending === "deny" ? "Denying…" : "Deny"}
        </Button>
      </div>
    </form>
  );
}

const OUTCOME_COPY: Record<QrApproveOutcome, (device: string) => { title: string; description: string }> = {
  approved: (device) => ({ title: `Done — ${device} is signed in`, description: "It opens Awesomic in a moment." }),
  denied: (device) => ({ title: "Sign-in denied", description: `Nothing was shared. ${device} stays signed out.` }),
  "wrong-number": () => ({
    title: "Wrong number — sign-in blocked for safety",
    description: "Start again on the other device.",
  }),
  expired: () => ({ title: "This code expired", description: "Start again on the other device." }),
};

/** What happened after Approve or Deny, in one calm line and a hint. */
export function QrApproveOutcomeView({ outcome, deviceLabel }: { outcome: QrApproveOutcome; deviceLabel: string }) {
  const copy = OUTCOME_COPY[outcome](deviceLabel);
  const Icon = outcome === "approved" ? CircleCheck : outcome === "wrong-number" ? ShieldAlert : CircleX;
  return (
    <div className="flex flex-col items-center gap-3 py-2 text-center" role="status">
      <Icon
        aria-hidden="true"
        className={cn("size-10", outcome === "approved" ? "text-success" : "text-muted-foreground")}
      />
      <p className="font-heading text-lg font-semibold text-foreground">{copy.title}</p>
      <p className="text-sm text-muted-foreground">{copy.description}</p>
    </div>
  );
}
