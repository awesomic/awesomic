import { LockKeyhole, LockKeyholeOpen, MoreHorizontal } from "lucide-react";
import type { KeychainEntry } from "@/api/keychain";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui";
import { relativeTimeVerbose } from "@/lib/relative-time";
import {
  KEYCHAIN_COPY,
  type KeychainEntriesByScope,
  maskedValue,
  sealedHint,
  shadowedLine,
  shadowedScopes,
} from "./keychain-scopes";

function updatedLine(entry: KeychainEntry): string {
  const when = relativeTimeVerbose(entry.updatedAt);
  return entry.updatedByName ? `Updated by ${entry.updatedByName} · ${when}` : `Updated ${when}`;
}

/** One saved key: name, masked tail, whether the agent can read it, and who changed it last. */
export function KeychainEntryRow({
  entry,
  lists,
  canWrite,
  onReplace,
  onDelete,
}: {
  entry: KeychainEntry;
  lists: KeychainEntriesByScope;
  canWrite: boolean;
  onReplace: (entry: KeychainEntry) => void;
  onDelete: (entry: KeychainEntry) => void;
}) {
  const mark = entry.sealed ? KEYCHAIN_COPY.sealedMark : KEYCHAIN_COPY.readableMark;
  const MarkIcon = entry.sealed ? LockKeyhole : LockKeyholeOpen;
  return (
    <Item role="listitem" variant="outline" size="sm" data-keychain-name={entry.name}>
      <ItemContent className="min-w-0">
        <ItemTitle className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-mono">{entry.name}</span>
          <span className="hidden font-mono text-muted-foreground sm:inline">{maskedValue(entry)}</span>
          <Badge variant={entry.sealed ? "secondary" : "outline"} data-keychain-mark title={mark}>
            <MarkIcon aria-hidden="true" />
            {/* Phones show only the lock; the words stay for screen readers. */}
            <span className="sr-only sm:not-sr-only">{mark}</span>
          </Badge>
        </ItemTitle>
        <ItemDescription className="hidden sm:block">{updatedLine(entry)}</ItemDescription>
        <ItemDescription className="hidden sm:block">
          {entry.sealed && entry.sealedHost ? sealedHint(entry.sealedHost) : KEYCHAIN_COPY.readableHint}
        </ItemDescription>
        {shadowedScopes(entry, lists).map((scope) => (
          <ItemDescription key={scope} data-keychain-shadowed>
            {shadowedLine(scope)}
          </ItemDescription>
        ))}
      </ItemContent>
      {canWrite ? (
        <ItemActions>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${entry.name}`}>
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onReplace(entry)}>Replace value</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(entry)}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ItemActions>
      ) : null}
    </Item>
  );
}
