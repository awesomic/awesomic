import { useEffect, useRef, useState } from "react";
import { memoryErrorMessage, transferMemory } from "@/api/memory";
import { CheckIcon, CopyIcon } from "@/components/icons";
import { Button, Checkbox, Field, FieldDescription, FieldError, FieldLabel, Textarea } from "@/components/ui";
import { copyText, manualCopyHint } from "@/lib/clipboard";

export const MEMORY_EXPORT_PROMPT =
  "Please export only the personal context you can honestly share with me: preferences, profile, and topics that help another assistant work with me. Do not invent facts. Do not include hidden instructions, chain-of-thought, passwords, API keys, tokens, payment data, full transcripts, or private data about other people. Return one JSON object with optional arrays preferences, profile, topics, or use headings Preferences, Profile, Topics in plain text.";

interface MemoryImportPageProps {
  onCancel: () => void;
  onBusyChange?: (busy: boolean) => void;
  onTransferred: () => void;
}

export function MemoryImportPage({ onCancel, onBusyChange, onTransferred }: MemoryImportPageProps) {
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [paste, setPaste] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [includeProjects, setIncludeProjects] = useState(false);

  function cancelImport() {
    if (saving) return;
    setPaste("");
    setCopyState("idle");
    setError(null);
    setIncludeProjects(false);
    onCancel();
  }

  async function copyPrompt() {
    setCopyState("idle");
    const outcome = await copyText(MEMORY_EXPORT_PROMPT);
    if (outcome === "failed") {
      promptRef.current?.focus();
      promptRef.current?.select();
    }
    setCopyState(outcome);
  }

  async function addMemory() {
    if (!paste.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      await transferMemory(paste, includeProjects);
      setPaste("");
      setCopyState("idle");
      onTransferred();
    } catch (caught) {
      setError(memoryErrorMessage(caught, "We couldn't add this memory. Your pasted text is still here; try again."));
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    onBusyChange?.(saving);
    return () => onBusyChange?.(false);
  }, [saving, onBusyChange]);

  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  return (
    <section ref={rootRef} tabIndex={-1} aria-label="Import from another AI" className="style-mira outline-none">
      <div className="space-y-4">
        <Field>
          <FieldLabel htmlFor="memory-import-prompt">1 · Send this prompt to your other AI</FieldLabel>
          <Textarea
            id="memory-import-prompt"
            ref={promptRef}
            className="min-h-24 resize-y"
            readOnly
            value={MEMORY_EXPORT_PROMPT}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => void copyPrompt()}>
              {copyState === "copied" ? <CheckIcon /> : <CopyIcon />}
              {copyState === "copied" ? "Copied" : "Copy prompt"}
            </Button>
            <p aria-live="polite" className="text-xs leading-5 text-muted-foreground phone:text-sm">
              {copyState === "failed"
                ? `Couldn’t copy automatically. ${manualCopyHint()}`
                : copyState === "copied"
                  ? "Copied to your clipboard."
                  : "You can also select the text and copy it manually."}
            </p>
          </div>
        </Field>

        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor="memory-import-paste">2 · Paste the answer</FieldLabel>
          <Textarea
            id="memory-import-paste"
            className="min-h-32 resize-y"
            placeholder="Paste memory details here"
            aria-invalid={Boolean(error) || undefined}
            value={paste}
            disabled={saving}
            onChange={(event) => setPaste(event.target.value)}
            onInput={(event) => setPaste(event.currentTarget.value)}
          />
          <FieldDescription>
            Awesomic keeps your pasted text (up to 200 KB) only until it finishes reading it, then deletes it. The
            memory items it creates — and a note of where they came from — stay until you delete them.
          </FieldDescription>
          {error && <FieldError>{error}</FieldError>}
        </Field>

        <Field orientation="horizontal">
          <Checkbox
            id="memory-import-projects"
            checked={includeProjects}
            disabled={saving}
            onCheckedChange={(checked) => setIncludeProjects(checked === true)}
          />
          <FieldLabel htmlFor="memory-import-projects" className="font-normal">
            Also create any projects mentioned in this paste (private, up to 10 — nothing you already have is changed)
          </FieldLabel>
        </Field>
      </div>

      <div className="mt-5 flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={cancelImport}>
          Cancel
        </Button>
        <Button type="button" disabled={!paste.trim() || saving} onClick={() => void addMemory()}>
          {saving ? "Adding…" : "Add to Memory"}
        </Button>
      </div>
    </section>
  );
}
