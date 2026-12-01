import { useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Input,
} from "../ui";

export interface PageDialog {
  kind: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
}

const TITLES: Record<PageDialog["kind"], string> = {
  alert: "This page says",
  confirm: "This page asks",
  prompt: "This page asks",
  beforeunload: "Leave this page?",
};

/**
 * A button that closes the dialog also fires its `onOpenChange(false)`: only the
 * first of the two answers the page, so one click is one answer.
 */
function useAnswerOnce<Args extends unknown[]>(onAnswer: (...args: Args) => void): (...args: Args) => void {
  const answered = useRef(false);
  return (...args) => {
    if (answered.current) return;
    answered.current = true;
    onAnswer(...args);
  };
}

/** A page's alert / confirm / prompt / leave dialog, answered on the person's behalf only when they choose. */
export function BrowserPageDialog({
  dialog,
  onAnswer: answerPage,
}: {
  dialog: PageDialog;
  onAnswer: (accept: boolean, promptText?: string) => void;
}) {
  const onAnswer = useAnswerOnce(answerPage);
  const [text, setText] = useState(dialog.defaultPrompt ?? "");
  const cancellable = dialog.kind !== "alert";
  return (
    <AlertDialog open onOpenChange={(open) => !open && onAnswer(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{TITLES[dialog.kind]}</AlertDialogTitle>
          <AlertDialogDescription className="break-words whitespace-pre-wrap">
            {dialog.message || (dialog.kind === "beforeunload" ? "Changes you made may not be saved." : "")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {dialog.kind === "prompt" && (
          <Input
            autoFocus
            value={text}
            aria-label="Answer"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && onAnswer(true, text)}
          />
        )}
        <AlertDialogFooter>
          {cancellable && <AlertDialogCancel onClick={() => onAnswer(false)}>Cancel</AlertDialogCancel>}
          <AlertDialogAction onClick={() => onAnswer(true, dialog.kind === "prompt" ? text : undefined)}>
            {dialog.kind === "beforeunload" ? "Leave" : "OK"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The page opened a file picker. A browser only opens the device's picker from
 * a click, so the person confirms here first; the files go to the page, never
 * to the project.
 */
export function BrowserFileChooserDialog({
  multiple,
  maxBytes,
  onAnswer: answerPage,
}: {
  multiple: boolean;
  maxBytes: number;
  onAnswer: (files: File[]) => void;
}) {
  const onAnswer = useAnswerOnce(answerPage);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const megabytes = Math.round(maxBytes / 1_000_000);
  return (
    <AlertDialog open onOpenChange={(open) => !open && onAnswer([])}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{multiple ? "This page wants files" : "This page wants a file"}</AlertDialogTitle>
          <AlertDialogDescription>
            Pick from this device. It goes only to this page — up to {megabytes} MB.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <input
          ref={inputRef}
          type="file"
          multiple={multiple}
          hidden
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            if (files.length === 0) return;
            const total = files.reduce((sum, file) => sum + file.size, 0);
            if (total > maxBytes) {
              setError(`That's too big. Pick up to ${megabytes} MB.`);
              event.target.value = "";
              return;
            }
            onAnswer(files);
          }}
        />
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => onAnswer([])}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              inputRef.current?.click();
            }}
          >
            {multiple ? "Choose files…" : "Choose file…"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
