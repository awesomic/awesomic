import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type ConnectedAccessScope,
  type ConnectedItem,
  type ConnectedScope,
  changeConnectedItemScope,
  listConnected,
  removeConnectedItem,
} from "@/api/connected";
import { Alert, Button, Input, Skeleton, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { useEditableProjectPicker } from "@/hooks/use-editable-projects";
import { switchAppConnection } from "@/hooks/use-personal-apps";
import { useAuthStore } from "@/stores/auth-store";
import { ConnectedRow } from "./ConnectedRow";
import type { ConnectScope } from "./ScopeSplitButton";

interface ConnectedListProps {
  scope?: ConnectedScope;
  scopeId?: string | null;
  onBrowse?: () => void;
}
export function ConnectedList({ scope = "user", scopeId, onBrowse }: ConnectedListProps) {
  const user = useAuthStore((state) => state.user);
  const [items, setItems] = useState<ConnectedItem[]>([]);
  const { projects } = useEditableProjectPicker(true);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | ConnectedItem["kind"]>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const loadRevision = useRef(0);
  const scopeKey = `${scope}:${scopeId ?? ""}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const load = useCallback(
    (showLoading = true) => {
      const revision = ++loadRevision.current;
      if (showLoading) setLoading(true);
      setError(null);
      void listConnected(scope, scopeId)
        .then((response) => {
          if (revision === loadRevision.current) setItems(response.items);
        })
        .catch((e: unknown) => {
          if (revision === loadRevision.current) {
            setError(e instanceof Error ? e.message : "Could not load connected items");
          }
        })
        .finally(() => {
          if (revision === loadRevision.current) setLoading(false);
        });
    },
    [scope, scopeId],
  );

  useEffect(() => load(), [load]);

  const remove = async (item: ConnectedItem) => {
    const mutationScopeKey = scopeKey;
    const previous = items;
    setBusyItemId(item.id);
    setItems((current) => current.filter((candidate) => candidate.id !== item.id));
    try {
      await removeConnectedItem(item);
      toast.success(`${item.name} removed`);
      if (scopeKeyRef.current === mutationScopeKey) load(false);
    } catch (mutationError) {
      if (scopeKeyRef.current === mutationScopeKey) setItems(previous);
      toast.error(mutationError instanceof Error ? mutationError.message : `Could not remove ${item.name}`);
      if (scopeKeyRef.current === mutationScopeKey) load(false);
    } finally {
      setBusyItemId(null);
    }
  };

  const changeScope = async (item: ConnectedItem, next: ConnectScope) => {
    const mutationScopeKey = scopeKey;
    const actorId = user?.id;
    const teamId = user?.teamId;
    let target: ConnectedAccessScope;
    if (next.type === "project") {
      target = next;
    } else if (next.type === "team" && teamId) {
      target = { type: "team", id: teamId };
    } else if (next.type === "user" && actorId) {
      target = { type: "user", id: actorId };
    } else {
      toast.error("This scope is not available for your account");
      return;
    }
    const previous = items;
    setBusyItemId(item.id);
    setItems((current) =>
      current.map((candidate) =>
        candidate.id === item.id ? { ...candidate, scopeType: target.type, scopeId: target.id, mine: true } : candidate,
      ),
    );
    try {
      await changeConnectedItemScope(item, target);
      toast.success(`${item.name} added for ${target.type === "user" ? "just you" : target.type}`);
      if (scopeKeyRef.current === mutationScopeKey) load(false);
    } catch (mutationError) {
      if (scopeKeyRef.current === mutationScopeKey) setItems(previous);
      toast.error(mutationError instanceof Error ? mutationError.message : `Could not update ${item.name}`);
      if (scopeKeyRef.current === mutationScopeKey) load(false);
    } finally {
      setBusyItemId(null);
    }
  };
  const setPaused = async (item: ConnectedItem, paused: boolean) => {
    if (item.manage?.kind !== "app_connection") return;
    const mutationScopeKey = scopeKey;
    const previous = items;
    setBusyItemId(item.id);
    // Flip first so the menu never offers the old action; revert if the server refuses.
    setItems((current) =>
      current.map((candidate) =>
        candidate.id === item.id ? { ...candidate, status: paused ? "paused" : "active" } : candidate,
      ),
    );
    const saved = await switchAppConnection({ id: item.manage.id, name: item.name }, !paused);
    if (scopeKeyRef.current === mutationScopeKey) {
      if (!saved) setItems(previous);
      load(false);
    }
    setBusyItemId(null);
  };
  const filtered = items.filter(
    (item) =>
      (kind === "all" || item.kind === kind || (kind === "app" && item.kind === "mcp")) &&
      item.name.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Connected</h2>
          <p className="text-sm text-muted-foreground">
            {scope === "user"
              ? "Apps and skills only you use"
              : scope === "team"
                ? "Everyone on the team can use"
                : "Anyone in this project can use"}
          </p>
          {scope !== "user" ? (
            <p className="text-xs text-muted-foreground">
              Connections stay owned by their author. Teammates can open results, but never use someone else’s sign-in.
            </p>
          ) : null}
        </div>
        {onBrowse ? (
          <Button variant="outline" onClick={onBrowse}>
            Browse apps
          </Button>
        ) : null}
      </div>
      <Input placeholder="Search connected items" value={query} onChange={(e) => setQuery(e.target.value)} />
      <ToggleGroup
        type="single"
        value={kind}
        onValueChange={(value) => {
          if (value) setKind(value as typeof kind);
        }}
        aria-label="Filter connected items"
      >
        <ToggleGroupItem value="all">All</ToggleGroupItem>
        <ToggleGroupItem value="app">Apps</ToggleGroupItem>
        <ToggleGroupItem value="skill">Skills</ToggleGroupItem>
        <ToggleGroupItem value="prompt">Prompts</ToggleGroupItem>
      </ToggleGroup>
      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      ) : error ? (
        <Alert variant="destructive">
          {error}
          <Button variant="ghost" size="sm" onClick={() => load()}>
            Retry
          </Button>
        </Alert>
      ) : filtered.length ? (
        <div className="space-y-2">
          {filtered.map((item) => (
            <ConnectedRow
              key={`${item.kind}-${item.id}`}
              item={item}
              projects={projects}
              busy={busyItemId !== null}
              canChangeScope={item.mine}
              allowTeam={
                item.manage?.kind === "app_connection" || item.manage?.kind === "app_scope"
                  ? Boolean(user?.teamId)
                  : user?.teamRole === "owner" || user?.teamRole === "admin"
              }
              teamReason={
                user?.teamId ? "Only team admins can add for the whole team" : "Join a team to add for the whole team"
              }
              {...(item.manage
                ? {
                    onChangeScope: (next: ConnectScope) => void changeScope(item, next),
                    onRemove: () => void remove(item),
                    onSetPaused: (paused: boolean) => void setPaused(item, paused),
                  }
                : {})}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          Nothing connected yet
        </div>
      )}
    </section>
  );
}
