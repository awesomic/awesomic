import { toast } from "sonner";
import { Input } from "@/components/ui";
import { type CopyOutcome, copyText, manualCopyHint } from "@/lib/clipboard";

/** Long enough to select the value and press the shortcut. */
const MANUAL_COPY_TOAST_DURATION_MS = 15_000;

/**
 * The visible answer to a failed copy: how to copy by hand on this device. Pass the value when it
 * is not already on screen, and the toast shows it in a field that selects itself on focus; pass
 * null when the caller's own copy of the text is visible (and ideally selected).
 */
export function showManualCopyToast(value: string | null): void {
  toast.error("Couldn't copy automatically", {
    duration: MANUAL_COPY_TOAST_DURATION_MS,
    description:
      value === null ? (
        manualCopyHint()
      ) : (
        <span className="flex flex-col gap-2">
          <span>{manualCopyHint()}</span>
          <Input
            readOnly
            value={value}
            aria-label="Text to copy"
            className="h-8 bg-background font-mono text-xs text-foreground"
            onFocus={(event) => event.currentTarget.select()}
          />
        </span>
      ),
  });
}

/** Copies `value`, then confirms with `copiedMessage` or shows the manual copy toast. */
export async function copyWithToast(value: string, copiedMessage: string): Promise<CopyOutcome> {
  const outcome = await copyText(value);
  if (outcome === "copied") toast.success(copiedMessage);
  else showManualCopyToast(value);
  return outcome;
}
