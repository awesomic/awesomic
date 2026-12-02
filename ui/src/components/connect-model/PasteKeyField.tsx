import { KeyRound, Loader2 } from "lucide-react";
import { type ClipboardEvent, type ReactElement, useState } from "react";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui";
import { type DetectedProviderKey, detectProviderKey } from "@/lib/provider-key-detect";

export const UNKNOWN_KEY_COPY =
  "That doesn't look like a key we know. Anthropic keys start with sk-ant-, OpenAI with sk-, OpenRouter with sk-or-.";

/**
 * One field for every key or token. Pasting checks it at once; typing checks on Enter or
 * "Check". The value stays masked: it is a secret, and the field is the only place it lives.
 */
export function PasteKeyField({
  busy,
  error,
  onDetected,
}: {
  busy: boolean;
  /** A save the parent tried and the provider refused; replaced by the next attempt. */
  error: string | null;
  onDetected: (detected: DetectedProviderKey) => void;
}): ReactElement {
  const [value, setValue] = useState("");
  const [unknown, setUnknown] = useState(false);

  function check(raw: string) {
    const detected = detectProviderKey(raw);
    setUnknown(detected === null && raw.trim().length > 0);
    if (!detected) return;
    setValue("");
    onDetected(detected);
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData("text/plain");
    if (!pasted) return;
    event.preventDefault();
    setValue(pasted.trim());
    check(pasted);
  }

  const message = unknown ? UNKNOWN_KEY_COPY : error;
  return (
    <div className="grid gap-1.5">
      <InputGroup className="h-10">
        <InputGroupAddon>
          <KeyRound aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="password"
          aria-label="Paste an API key or token"
          aria-invalid={message ? true : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder="Got a key? Paste it. We'll figure out the rest."
          value={value}
          disabled={busy}
          onChange={(event) => {
            setValue(event.target.value);
            setUnknown(false);
          }}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              check(value);
            }
          }}
        />
        <InputGroupAddon align="inline-end">
          {busy ? (
            <Loader2 className="animate-spin" aria-label="Checking the key" />
          ) : value ? (
            <InputGroupButton type="button" size="xs" onClick={() => check(value)}>
              Check
            </InputGroupButton>
          ) : null}
        </InputGroupAddon>
      </InputGroup>
      {message ? (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      ) : (
        <span className="text-xs text-muted-foreground">
          Anthropic, OpenAI, OpenRouter or a Claude plan token. Stored encrypted, on this server.
        </span>
      )}
    </div>
  );
}
