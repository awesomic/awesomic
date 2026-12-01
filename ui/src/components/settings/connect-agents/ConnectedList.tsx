import { KeyRound, ShieldCheck } from "lucide-react";
import type { ConnectEntry } from "@/api/connect-agents";
import {
  Button,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  Skeleton,
} from "@/components/ui";
import { ClientLogo, connectClientFromLabel } from "./client-logo";

export const connectionDate = (v: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(v));
export const connectionDetail = (entry: ConnectEntry): string | null =>
  entry.kind === "oauth" && entry.redirectHost ? `Returns to ${entry.redirectHost}` : null;
export function ConnectedList({
  entries,
  loading,
  onDisconnect,
}: {
  entries: ConnectEntry[];
  loading: boolean;
  onDisconnect: (entry: ConnectEntry) => void;
}) {
  // A refresh keeps the rows on screen; only the first load, with nothing to show yet, gets a placeholder.
  if (loading && !entries.length) return <Skeleton aria-label="Loading connected agents" className="h-16 w-full" />;
  // The client picker below is the empty state: nothing connected means no list at all.
  if (!entries.length) return null;
  return (
    <div className="space-y-2">
      <h3 id="connected-agents-label" className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <ShieldCheck aria-hidden className="size-3.5" />
        Connected
      </h3>
      <ItemGroup aria-labelledby="connected-agents-label">
        {entries.map((entry) => {
          const client = entry.kind === "oauth" ? connectClientFromLabel(entry.label) : null;
          return (
            <Item key={entry.id} role="listitem" variant="outline">
              <ItemMedia variant="image" className="border bg-background text-muted-foreground">
                {entry.kind === "personal_key" ? (
                  <KeyRound aria-hidden className="size-5" />
                ) : (
                  <ClientLogo client={client ?? "Any MCP client"} />
                )}
              </ItemMedia>
              {/* Names and details tell same-name grants and keys apart; never clip them. */}
              <ItemContent>
                <ItemTitle className="line-clamp-none">{entry.label}</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {entry.kind === "oauth" ? "Approved in browser" : `Access key · awsk_…${entry.last4 ?? ""}`} ·
                  Connected {connectionDate(entry.createdAt)} ·{" "}
                  {entry.lastUsedAt ? `Last used ${connectionDate(entry.lastUsedAt)}` : "Not used yet"} ·{" "}
                  {entry.scopes.includes("chat") ? "Can start chats" : "Read only"}
                  {connectionDetail(entry) ? ` · ${connectionDetail(entry)}` : ""}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`${entry.kind === "personal_key" ? "Revoke key" : "Disconnect"} ${entry.label}`}
                  data-connect-entry-action
                  data-entry-id={entry.id}
                  onClick={() => onDisconnect(entry)}
                >
                  {entry.kind === "personal_key" ? "Revoke key" : "Disconnect"}
                </Button>
              </ItemActions>
            </Item>
          );
        })}
      </ItemGroup>
    </div>
  );
}
