import { ArrowRight, KeyRound } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { PromptDocumentSelection } from "@/components/prompt/prompt-document";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import {
  type DetectedProviderKey,
  detectedKeyLabel,
  detectPastedKeyInPrompt,
  maskProviderKey,
} from "@/lib/provider-key-detect";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";
import { useModelAccessStore } from "@/stores/model-access-store";
import { saveDetectedKey } from "./save-detected-key";

type PasteText = (text: string, selection: PromptDocumentSelection) => boolean;

interface PendingPaste {
  text: string;
  selection: PromptDocumentSelection;
  detected: DetectedProviderKey;
}

/**
 * Catches a provider key pasted into the prompt composer before it lands in a prompt (and from
 * there in a transcript): "That looks like an Anthropic key" → Connect key, or Keep it as text.
 * Only for an admin of a self-hosted Studio, the one person who can connect a server key there.
 *
 * `fallback` is the composer's own paste handler; `insertText` puts the text in when the person
 * keeps it. Render `dialog` once beside the composer.
 */
export function useComposerKeyPaste({
  fallback,
  insertText,
}: {
  fallback: PasteText;
  insertText: (text: string, selection: PromptDocumentSelection) => void;
}): { onPasteText: PasteText; dialog: ReactElement } {
  const [pending, setPending] = useState<PendingPaste | null>(null);
  const canManage = useModelAccessStore((state) => state.access?.canManage === true);
  const loadAccess = useModelAccessStore((state) => state.load);
  const signedIn = useAuthStore((state) => state.user !== null);
  // Awesomic's own cloud runs on Studio keys: never offer to replace them from a composer.
  const selfHosted = useAwesomicConnectionStore((state) => state.connection?.enabled === true);
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;

  useEffect(() => {
    if (signedIn && selfHosted) void loadAccess();
  }, [signedIn, selfHosted, loadAccess]);

  const onPasteText = useCallback<PasteText>(
    (text, selection) => {
      const detected = selfHosted && canManage ? detectPastedKeyInPrompt(text) : null;
      if (!detected) return fallbackRef.current(text, selection);
      setPending({ text, selection, detected });
      return true;
    },
    [canManage, selfHosted],
  );

  const keepAsText = useCallback(() => {
    if (pending) insertText(pending.text, pending.selection);
    setPending(null);
  }, [insertText, pending]);

  return {
    onPasteText,
    dialog: <KeyPasteDialog pending={pending} onKeep={keepAsText} onDone={() => setPending(null)} />,
  };
}

function KeyPasteDialog({
  pending,
  onKeep,
  onDone,
}: {
  pending: PendingPaste | null;
  onKeep: () => void;
  onDone: () => void;
}): ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (pending) setError(null);
  }, [pending]);

  async function connect() {
    if (!pending) return;
    setSaving(true);
    setError(null);
    const result = await saveDetectedKey(pending.detected);
    setSaving(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    // Never echo the key: the label says what was connected, nothing more.
    toast.success(`${detectedKeyLabel(pending.detected)} connected`);
    onDone();
  }

  const label = pending ? detectedKeyLabel(pending.detected) : "";
  return (
    <Dialog open={pending !== null} onOpenChange={(open) => !open && !saving && onDone()}>
      <DialogContent className="grid-cols-1 gap-5 sm:max-w-md!">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl!">
            <KeyRound className="size-5" aria-hidden /> That looks like {articleFor(label)} {label}
          </DialogTitle>
          <DialogDescription>Keys don't belong in prompts. Connect it instead?</DialogDescription>
        </DialogHeader>
        {pending ? (
          <div className="truncate rounded-lg bg-muted/60 px-3 py-2 font-mono text-sm">
            {maskProviderKey(pending.detected.key)}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="ghost" className="text-muted-foreground" disabled={saving} onClick={onKeep}>
            Keep it as text
          </Button>
          <Button disabled={saving} onClick={() => void connect()}>
            {saving ? "Checking…" : "Connect key"}
            <ArrowRight />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function articleFor(label: string): string {
  return /^[AEIOU]/i.test(label) ? "an" : "a";
}
