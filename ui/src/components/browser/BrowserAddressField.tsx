import { GlobeIcon, LockIcon, SearchIcon, TriangleAlertIcon } from "lucide-react";
import { type RefObject, useImperativeHandle, useRef, useState } from "react";
import { secureFaviconUrl } from "../../lib/url-metadata";
import { Command, CommandGroup, CommandItem, CommandList, InputGroup, InputGroupAddon, InputGroupInput } from "../ui";
import { cn } from "../ui/cn";
import { displayHost, editableAddress, isInsecureUrl, isNewTabUrl, resolveAddressInput } from "./browser-address";
import { useBrowserHistory } from "./use-browser-history";

export interface AddressFieldHandle {
  focus: () => void;
}

/** A site's favicon through the public favicon resolver, or a globe. */
export function SiteIcon({ url, className }: { url: string; className?: string | undefined }) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = secureFaviconUrl(url);
  if (!src || failed === src) return <GlobeIcon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      referrerPolicy="no-referrer"
      draggable={false}
      className={cn("size-3.5 shrink-0 rounded-xs", className)}
      onError={() => setFailed(src)}
    />
  );
}

/**
 * The address field. At rest it reads like a browser's: a lock and the site's
 * host, or "Not secure" for plain http. Focused, it holds the full address
 * (selected) and suggests from the person's history; Enter opens an address or
 * searches the web, Esc puts the page's address back.
 */
export function BrowserAddressField({
  projectId,
  url,
  disabled,
  onNavigate,
  handleRef,
  autoFocus,
  quietUntilTyped,
  keyShortcuts,
  className,
}: {
  projectId: string;
  url: string;
  disabled?: boolean;
  onNavigate: (url: string) => void;
  handleRef?: RefObject<AddressFieldHandle | null>;
  autoFocus?: boolean;
  /** No suggestion list until the person types (the new-tab page already lists recent pages). */
  quietUntilTyped?: boolean;
  /** The shortcut that focuses this field, for assistive tech (`aria-keyshortcuts`). */
  keyShortcuts?: string;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [editing, setEditing] = useState(Boolean(autoFocus));
  const [text, setText] = useState(autoFocus ? editableAddress(url) : "");
  const [selected, setSelected] = useState("");
  const typed = text.trim() !== editableAddress(url).trim() ? text : "";
  const history = useBrowserHistory(projectId, typed, editing);
  const resolved = resolveAddressInput(text);

  useImperativeHandle(handleRef, () => ({ focus: () => inputRef.current?.focus() }), []);

  const startEditing = () => {
    setText(editableAddress(url));
    setEditing(true);
    requestAnimationFrame(() => inputRef.current?.select());
  };
  const stopEditing = () => {
    setEditing(false);
    setSelected("");
  };
  const go = (target: string) => {
    onNavigate(target);
    stopEditing();
    inputRef.current?.blur();
  };

  const host = displayHost(url);
  const insecure = isInsecureUrl(url);
  const atRest = !editing;

  return (
    <Command
      shouldFilter={false}
      loop
      value={selected}
      onValueChange={setSelected}
      className={cn("relative overflow-visible rounded-none bg-transparent p-0", className)}
    >
      <InputGroup
        className={cn(
          "app-region-no-drag h-7 rounded-lg border-transparent bg-muted/60 transition-colors hover:bg-muted",
          editing && "border-ring bg-background hover:bg-background",
        )}
      >
        <InputGroupAddon align="inline-start" className="pl-2.5">
          {editing ? (
            <SearchIcon aria-hidden />
          ) : insecure ? (
            <span className="flex items-center gap-1 text-warning">
              <TriangleAlertIcon aria-hidden />
              Not secure
            </span>
          ) : isNewTabUrl(url) ? (
            <SearchIcon aria-hidden />
          ) : (
            <>
              <LockIcon aria-hidden />
              <span className="sr-only">Secure connection</span>
            </>
          )}
        </InputGroupAddon>
        <InputGroupInput
          ref={inputRef}
          aria-label="Address"
          aria-keyshortcuts={keyShortcuts}
          placeholder="Search or enter a web address"
          disabled={disabled}
          autoFocus={autoFocus}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          inputMode="url"
          enterKeyHint="go"
          value={atRest ? host : text}
          onChange={(event) => {
            setText(event.target.value);
            setSelected("");
          }}
          onFocus={() => !editing && startEditing()}
          onBlur={() => stopEditing()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setText(editableAddress(url));
              stopEditing();
              inputRef.current?.blur();
              return;
            }
            // With nothing highlighted, Enter goes where the text points.
            if (event.key === "Enter" && !selected && resolved) {
              event.preventDefault();
              go(resolved.url);
            }
          }}
          className={cn("text-xs", atRest && "text-foreground")}
        />
      </InputGroup>
      {editing && (resolved || history.entries.length > 0) && (!quietUntilTyped || text.trim() !== "") && (
        <CommandList
          // Pressing a suggestion must not blur the field before it is chosen.
          onMouseDown={(event) => event.preventDefault()}
          className="absolute inset-x-0 top-full z-40 mt-1 max-h-80 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {resolved && (
            <CommandGroup>
              <CommandItem value={`go:${resolved.url}`} onSelect={() => go(resolved.url)}>
                {resolved.kind === "url" ? <GlobeIcon /> : <SearchIcon />}
                <span className="min-w-0 flex-1 truncate">
                  {resolved.kind === "url" ? resolved.host : `Search the web for “${resolved.query}”`}
                </span>
              </CommandItem>
            </CommandGroup>
          )}
          {history.entries.length > 0 && (
            <CommandGroup heading="History">
              {history.entries.map((entry) => (
                <CommandItem key={entry.url} value={`history:${entry.url}`} onSelect={() => go(entry.url)}>
                  <SiteIcon url={entry.url} />
                  <span className="min-w-0 flex-1 truncate">{entry.title || displayHost(entry.url)}</span>
                  <span className="max-w-40 shrink-0 truncate text-muted-foreground">{displayHost(entry.url)}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
      )}
    </Command>
  );
}
