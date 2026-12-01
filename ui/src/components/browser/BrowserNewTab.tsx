import { HistoryIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { clearBrowserHistory } from "../../api/browser";
import { Button, ConfirmDialog, Item } from "../ui";
import { BrowserAddressField, SiteIcon } from "./BrowserAddressField";
import { displayHost } from "./browser-address";
import { useBrowserHistory } from "./use-browser-history";

/**
 * A blank tab: the address field, focused, and the eight pages the person
 * opened most recently in this project. History is theirs alone.
 */
export function BrowserNewTab({ projectId, onNavigate }: { projectId: string; onNavigate: (url: string) => void }) {
  const recent = useBrowserHistory(projectId, "", true, 8);
  const [confirmClear, setConfirmClear] = useState(false);

  const clear = () => {
    recent.clearLocal();
    clearBrowserHistory(projectId).then(
      () => toast.success("History cleared"),
      (error: unknown) => {
        console.warn("[browser] clearing history failed", error);
        toast.error("Couldn't clear history. Try again.");
        recent.reload();
      },
    );
  };

  return (
    <div className="absolute inset-0 z-10 flex justify-center overflow-y-auto bg-background px-5 pt-[14vh] pb-10 phone:pt-10">
      <div className="flex w-full max-w-xl flex-col gap-8 animate-fade-in">
        <div className="flex flex-col items-center gap-4">
          <h2 className="font-heading text-lg font-semibold tracking-tight">Where to?</h2>
          <BrowserAddressField
            projectId={projectId}
            url=""
            autoFocus
            quietUntilTyped
            onNavigate={onNavigate}
            className="w-full [&_[data-slot=input-group]]:h-10 [&_[data-slot=input-group]]:rounded-xl [&_input]:text-sm"
          />
        </div>
        {recent.entries.length > 0 && (
          <section aria-label="Recent pages" className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <HistoryIcon aria-hidden className="size-3.5" />
                Recent
              </h3>
              <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setConfirmClear(true)}>
                Clear history
              </Button>
            </div>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {recent.entries.map((entry) => (
                <li key={entry.url}>
                  {/* An Item, not a Button: a Button's fixed row height would clip the two text lines. */}
                  <Item
                    asChild
                    variant="outline"
                    className="h-full flex-col flex-nowrap items-start gap-2 rounded-xl text-left hover:bg-muted/50"
                  >
                    <button type="button" title={entry.url} onClick={() => onNavigate(entry.url)}>
                      <SiteIcon url={entry.url} className="size-5" />
                      <span className="line-clamp-2 w-full text-xs leading-4 font-medium">
                        {entry.title || displayHost(entry.url)}
                      </span>
                      <span className="w-full truncate text-xs text-muted-foreground">{displayHost(entry.url)}</span>
                    </button>
                  </Item>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear browsing history?"
        description="Your history in this project goes away. Your tabs and logins stay."
        confirmLabel="Clear history"
        destructive
        onConfirm={clear}
      />
    </div>
  );
}
