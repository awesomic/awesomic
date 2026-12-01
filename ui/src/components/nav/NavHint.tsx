import { useState } from "react";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { Alert, AlertDescription, AlertTitle, Button } from "../ui";

function wasDismissed(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.navHintDismissed) === "1";
  } catch {
    return false;
  }
}

/** One-time note for people used to the single sidebar: where messages, settings and help went. */
export function NavHint() {
  const [visible, setVisible] = useState(() => !wasDismissed());
  if (!visible) return null;
  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(STORAGE_KEYS.navHintDismissed, "1");
    } catch {
      // The note then shows again next visit.
    }
  };
  return (
    <Alert
      data-nav-hint
      className="fixed bottom-4 left-[calc(var(--nav-rail-width)+0.75rem)] z-30 hidden w-72 shadow-lg md:block"
    >
      <AlertTitle>Navigation moved</AlertTitle>
      <AlertDescription>
        <p>
          Your messages, projects, settings and help now live in the bar on the left. Tasks are still one click away.
        </p>
        <Button size="sm" className="mt-2" onClick={dismiss}>
          Got it
        </Button>
      </AlertDescription>
    </Alert>
  );
}
