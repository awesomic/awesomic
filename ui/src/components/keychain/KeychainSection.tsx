import { KeyRound, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  deleteKeychainEntry,
  type KeychainEntry,
  type KeychainEntryInput,
  type KeychainScopeType,
  listKeychainEntries,
  putKeychainEntry,
} from "@/api/keychain";
import {
  Button,
  ConfirmDialog,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  ItemGroup,
  Skeleton,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { KEYCHAIN_NAME_PATTERN } from "@/lib/keychain-known-prefixes";
import { useAuthStore } from "@/stores/auth-store";
import { AddKeychainEntrySheet, type KeychainScopeOption } from "./AddKeychainEntrySheet";
import { KeychainEntryRow } from "./KeychainEntryRow";
import {
  KEYCHAIN_COPY,
  KEYCHAIN_SCOPE_LABELS,
  KEYCHAIN_SCOPE_PRECEDENCE,
  KEYCHAIN_SCOPE_SUBTITLES,
  type KeychainEntriesByScope,
} from "./keychain-scopes";

const EMPTY_ENTRIES: KeychainEntry[] = [];

type SheetState = { open: false } | { open: true; initialName: string | null; replacing: KeychainEntry | null };

function upsertByName(list: KeychainEntry[], entry: KeychainEntry): KeychainEntry[] {
  const rest = list.filter((item) => item.name !== entry.name);
  return [...rest, entry].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Keys the agent can use, by scope. Mounted on `/settings/keychain` (Just me | Team)
 * and in project settings (This project | Just me | Team) when given a project.
 * With a project, `canEditProject` stays `undefined` until the project has loaded.
 */
export function KeychainSection({
  projectId,
  canEditProject,
}: {
  projectId?: string | undefined;
  canEditProject?: boolean | undefined;
}) {
  const user = useAuthStore((s) => s.user);
  const [searchParams, setSearchParams] = useSearchParams();

  const scopeIds = useMemo(() => {
    const ids: Partial<Record<KeychainScopeType, string>> = {};
    if (projectId) ids.project = projectId;
    if (user?.id) ids.user = user.id;
    if (user?.teamId) ids.team = user.teamId;
    return ids;
  }, [projectId, user?.id, user?.teamId]);
  const scopes = KEYCHAIN_SCOPE_PRECEDENCE.filter((scope) => scopeIds[scope]);
  const isTeamAdmin = user?.role === "admin" || user?.teamRole === "owner" || user?.teamRole === "admin";
  const canWrite = (scope: KeychainScopeType) =>
    scope === "project" ? canEditProject === true : scope === "team" ? isTeamAdmin : true;

  const [active, setActive] = useState<KeychainScopeType>(scopes[0] ?? "user");
  const [lists, setLists] = useState<KeychainEntriesByScope>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [sheet, setSheet] = useState<SheetState>({ open: false });
  const [pendingDelete, setPendingDelete] = useState<KeychainEntry | null>(null);

  const scopeKey = scopes.map((scope) => `${scope}:${scopeIds[scope]}`).join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: scopeKey captures every scope id.
  useEffect(() => {
    let alive = true;
    setLoadFailed(false);
    Promise.all(scopes.map(async (scope) => [scope, await listKeychainEntries(scope, scopeIds[scope] ?? "")] as const))
      .then((loaded) => {
        if (alive) setLists(Object.fromEntries(loaded));
      })
      .catch(() => {
        if (alive) setLoadFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [scopeKey]);

  // The agent's "missing key" link: `?tab=keychain&add=NAME` opens the sheet once with NAME filled.
  // It waits for the project's permissions, so an editor's sheet starts on This project, not Just me.
  const permissionsKnown = !projectId || canEditProject !== undefined;
  useEffect(() => {
    const requested = searchParams.get("add");
    if (requested === null || !permissionsKnown) return;
    if (KEYCHAIN_NAME_PATTERN.test(requested)) setSheet({ open: true, initialName: requested, replacing: null });
    const next = new URLSearchParams(searchParams);
    next.delete("add");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, permissionsKnown]);

  const setScopeList = useCallback((scope: KeychainScopeType, update: (list: KeychainEntry[]) => KeychainEntry[]) => {
    setLists((current) => ({ ...current, [scope]: update(current[scope] ?? EMPTY_ENTRIES) }));
  }, []);

  /** Optimistic: the row appears before the request and is restored if the save fails. */
  const saveEntry = async (scope: KeychainScopeType, name: string, input: KeychainEntryInput) => {
    const scopeId = scopeIds[scope] ?? "";
    const previous = lists[scope] ?? EMPTY_ENTRIES;
    const existing = previous.find((item) => item.name === name);
    const now = new Date().toISOString();
    const optimistic: KeychainEntry = {
      id: existing?.id ?? `pending:${name}`,
      scopeType: scope,
      scopeId,
      name,
      maskedTail: input.value.length >= 16 ? input.value.slice(-4) : null,
      description: input.description ?? null,
      sealed: input.sealed ?? false,
      sealedHost: input.sealedHost ?? null,
      sealedHeader: input.sealedHeader ?? null,
      updatedBy: user?.id ?? null,
      updatedByName: user?.name ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    setScopeList(scope, (list) => upsertByName(list, optimistic));
    try {
      const saved = await putKeychainEntry(scope, scopeId, name, input);
      setScopeList(scope, (list) => upsertByName(list, saved));
      return saved;
    } catch (error) {
      setScopeList(scope, () => previous);
      throw error;
    }
  };

  const removeEntry = async (entry: KeychainEntry) => {
    setScopeList(entry.scopeType, (list) => list.filter((item) => item.id !== entry.id));
    try {
      await deleteKeychainEntry(entry.id);
    } catch (error) {
      setScopeList(entry.scopeType, (list) => upsertByName(list, entry));
      throw error;
    }
  };

  const confirmDelete = (entry: KeychainEntry) => {
    removeEntry(entry).then(
      () => toast.success(`${entry.name} deleted`),
      () => toast.error(`Couldn't delete ${entry.name}`),
    );
  };

  const scopeOptions: KeychainScopeOption[] = scopes.map((scope) => ({ scope, writable: canWrite(scope) }));
  const sealedInUse = (lists.project ?? EMPTY_ENTRIES)
    .concat(lists.team ?? EMPTY_ENTRIES)
    .filter((entry) => entry.sealed).length;
  const entries = lists[active];
  const activeWritable = canWrite(active);

  return (
    <section aria-label="Keychain" className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-xs leading-5 text-muted-foreground">{KEYCHAIN_SCOPE_SUBTITLES[active]}</p>
        {activeWritable ? (
          <Button size="sm" onClick={() => setSheet({ open: true, initialName: null, replacing: null })}>
            <Plus />
            Add key
          </Button>
        ) : null}
      </div>

      {scopes.length > 1 ? (
        <ToggleGroup
          type="single"
          variant="outline"
          spacing={0}
          value={active}
          onValueChange={(value) => value && setActive(value as KeychainScopeType)}
          aria-label="Keychain scope"
        >
          {scopes.map((scope) => (
            <ToggleGroupItem key={scope} value={scope}>
              {KEYCHAIN_SCOPE_LABELS[scope]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : null}

      {active === "team" && !activeWritable ? (
        <p className="text-xs text-muted-foreground">{KEYCHAIN_COPY.teamReadOnly}</p>
      ) : null}

      {loadFailed ? (
        <p className="text-xs text-destructive">We couldn't load these keys. Reload to try again.</p>
      ) : entries === undefined ? (
        <Skeleton className="h-16 w-full rounded-lg" />
      ) : entries.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRound />
            </EmptyMedia>
            <EmptyDescription>{KEYCHAIN_COPY.empty}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup className="gap-2">
          {entries.map((entry) => (
            <KeychainEntryRow
              key={entry.id}
              entry={entry}
              lists={lists}
              canWrite={activeWritable}
              onReplace={(target) => setSheet({ open: true, initialName: target.name, replacing: target })}
              onDelete={setPendingDelete}
            />
          ))}
        </ItemGroup>
      )}

      <p className="text-xs text-muted-foreground">{KEYCHAIN_COPY.footer}</p>

      {sheet.open ? (
        <AddKeychainEntrySheet
          open
          onOpenChange={(open) => !open && setSheet({ open: false })}
          scopes={scopeOptions}
          defaultScope={sheet.replacing?.scopeType ?? (activeWritable ? active : (scopes.find(canWrite) ?? active))}
          initialName={sheet.initialName}
          replacing={sheet.replacing}
          sealedInUse={sealedInUse}
          onSave={saveEntry}
          onDiscard={removeEntry}
          isSaved={(scope, name) => (lists[scope] ?? EMPTY_ENTRIES).some((item) => item.name === name)}
        />
      ) : null}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={`Delete ${pendingDelete?.name ?? "this key"}?`}
        description={
          pendingDelete?.sealed
            ? "It stops at the next message; a running reply keeps it until it ends."
            : "The agent stops getting it from the next message."
        }
        confirmLabel="Delete"
        destructive
        onConfirm={() => pendingDelete && confirmDelete(pendingDelete)}
      />
    </section>
  );
}
