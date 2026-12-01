import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { ReactElement } from "react";
import { TABLET_TOUCH_TOOLBAR } from "../../lib/tablet-touch";
import { Button, cn, InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "../ui";
import type { ChatSearchController } from "./use-chat-search";

/**
 * The find bar of an open chat. On a desktop it floats over the top corner of
 * the transcript, like a browser's find bar; on a phone it covers the chat's
 * header while it is open. Matches run newest first, so Enter (or ▲) steps up
 * to an older match and Shift+Enter (or ▼) down to a newer one.
 */
export function ChatSearchBar({ search }: { search: ChatSearchController }): ReactElement {
  const searching = search.query.trim() !== "";
  // The count speaks for the query it was made for; while a long chat catches up
  // with the typing it says nothing, rather than a "No results" that is not true.
  const counted = searching && search.matchedQuery === search.query;
  let counter = "";
  if (counted) counter = search.total === 0 ? "No results" : `${search.activeIndex + 1} of ${search.total}`;
  return (
    <search
      // biome-ignore lint/a11y/noRedundantRoles: Safari 16 and older give the element no search landmark.
      role="search"
      aria-label="Search this chat"
      data-testid="chat-search"
      className="absolute top-2 right-3 z-50 block w-80 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-md phone:inset-x-0 phone:top-0 phone:w-auto phone:rounded-none phone:border-x-0 phone:border-t-0 phone:px-3 phone:py-2 phone:shadow-sm"
      // Escape closes from anywhere in the bar, the step buttons included.
      onKeyDown={(event) => {
        // An Escape that cancels an IME composition is the composition's, not the bar's.
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        search.close();
      }}
    >
      {/* Under a finger past phone width: 40px steps and a 16px field iOS won't zoom into. */}
      <div className={cn("flex items-center gap-1", TABLET_TOUCH_TOOLBAR)}>
        <InputGroup className="min-w-0 flex-1 not-phone:pointer-coarse:h-10! not-phone:pointer-coarse:[&_input]:text-base!">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            ref={search.inputRef}
            // The reader opened the bar to type: the field takes the keys.
            autoFocus
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            value={search.query}
            placeholder="Search this chat"
            aria-label="Search this chat"
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => search.setQuery(event.target.value)}
            onKeyDown={(event) => {
              // The Enter that confirms an IME candidate (Japanese, Chinese, Korean) is not a step;
              // Safari flags it only by keyCode 229.
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              search.step(event.shiftKey ? -1 : 1);
            }}
          />
          {/* Mounted while empty too: a screen reader only announces changes to a live region it already knows. */}
          <InputGroupAddon align="inline-end">
            <InputGroupText role="status" className="tabular-nums">
              {counter}
            </InputGroupText>
          </InputGroupAddon>
        </InputGroup>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Older match"
          title="Older match (Enter)"
          disabled={search.total === 0}
          onClick={() => search.step(1)}
        >
          <ChevronUp />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Newer match"
          title="Newer match (Shift+Enter)"
          disabled={search.total === 0}
          onClick={() => search.step(-1)}
        >
          <ChevronDown />
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close search" onClick={search.close}>
          <X />
        </Button>
      </div>
      {searching && search.hasEarlier ? (
        <p className="px-2 pt-1 text-xs text-muted-foreground">
          Only loaded messages are searched. Scroll up to load earlier ones.
        </p>
      ) : null}
    </search>
  );
}
