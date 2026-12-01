import { useEffect, useRef, useState } from "react";
import {
  createMemory,
  deleteMemory,
  type MemoryCategory,
  type MemoryItem,
  memoryErrorMessage,
  updateMemory,
  updateMemoryRefreshSettings,
} from "@/api/memory";
import { PencilIcon, PlusIcon, TrashIcon } from "@/components/icons";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldError,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from "@/components/ui";
import {
  formatBytes,
  groupByCategory,
  MEMORY_CATEGORY_LABELS,
  MEMORY_CATEGORY_ORDER,
  memorySourceLabel,
} from "./memory-ui";
import type { MemorySettingsState } from "./use-memory-settings";

type MemoryPageProps = MemorySettingsState & {
  notice?: string | null;
  onNoticeShown?: () => void;
  onOpenImport: () => void;
};

export function MemoryPage({
  items,
  renderedBytes,
  renderedLimitBytes,
  aggregateRevision,
  refreshSettings,
  loading,
  loadError,
  notice: incomingNotice,
  onNoticeShown,
  onOpenImport,
  onRefreshSettings,
  onReload,
  onChanged,
}: MemoryPageProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<MemoryItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!incomingNotice) return;
    setNotice(incomingNotice);
    onNoticeShown?.();
  }, [incomingNotice, onNoticeShown]);
  const [refreshSaving, setRefreshSaving] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  async function setRefreshEnabled(enabled: boolean) {
    if (!refreshSettings || refreshSaving) return;
    const previous = refreshSettings;
    onRefreshSettings({ ...refreshSettings, enabled });
    setRefreshSaving(true);
    setRefreshError(null);
    try {
      onRefreshSettings(await updateMemoryRefreshSettings({ enabled }));
      setNotice(enabled ? "Daily refresh resumed." : "Daily refresh paused.");
    } catch {
      onRefreshSettings(previous);
      setRefreshError("We couldn't change daily refresh. Try again.");
    } finally {
      setRefreshSaving(false);
    }
  }

  const groups = groupByCategory(items);
  const refreshPaused = (refreshSettings?.consecutiveFailures ?? 0) >= 2 && Boolean(refreshSettings?.pausedReason);

  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  return (
    <section ref={rootRef} tabIndex={-1} className="style-mira outline-none" aria-labelledby="memory-page-heading">
      <div className="rounded-lg border border-border bg-background p-3 phone:p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground phone:text-base">Daily refresh</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
              Once a day, Awesomic reviews only the messages you wrote here and updates the Memory it saved
              automatically. It never reads attachments, imported transcripts, or other people's messages, and it never
              rewrites an item you imported or edited yourself.
            </p>
            <p className="mt-2 text-xs leading-5 text-muted-foreground phone:text-sm">
              {refreshPaused
                ? "Paused after two failed refreshes. Turn it back on and we'll try again at the next daily run."
                : `${refreshSettings?.enabled ? "On" : "Paused"}${
                    refreshSettings
                      ? ` · ${refreshSettings.model} · $${refreshSettings.perRunCapUsd.toFixed(2)} per run · $${refreshSettings.monthlyCapUsd.toFixed(2)} monthly cap`
                      : ""
                  }`}
            </p>
            {refreshError && (
              <p role="alert" className="mt-2 text-xs leading-5 text-destructive phone:text-sm">
                {refreshError}
              </p>
            )}
          </div>
          <Switch
            id="memory-daily-refresh"
            aria-label="Daily refresh"
            checked={refreshSettings?.enabled ?? true}
            disabled={!refreshSettings || refreshSaving}
            onCheckedChange={(checked) => void setRefreshEnabled(checked)}
          />
        </div>
      </div>

      <div className="mt-5 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 id="memory-page-heading" className="text-sm font-medium text-foreground phone:text-base">
            Saved Memory
          </h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
            Awesomic saves these when you add or import them, when you ask it to remember something in a chat, or from
            the daily refresh. {formatBytes(renderedBytes)} of {formatBytes(renderedLimitBytes)} used — when it is full,
            delete or shorten an item to make room.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button type="button" variant="outline" disabled={adding} onClick={() => setAdding(true)}>
            <PlusIcon />
            Add
          </Button>
          <Button type="button" variant="outline" onClick={onOpenImport}>
            Import
          </Button>
        </div>
      </div>

      {adding && (
        <MemoryAddForm
          onCancel={() => setAdding(false)}
          onAdded={(addedItem, bytes, limit, revision) => {
            // Memory is one revisioned list: if anything else changed it since this page loaded
            // (a chat save, the daily refresh, another tab), reload instead of appending to a stale
            // list, so later edits keep their conflict check.
            if (revision === aggregateRevision + 1) onChanged([...items, addedItem], bytes, limit, revision);
            else void onReload({ silent: true });
            setNotice("Memory added.");
            setAdding(false);
          }}
        />
      )}

      {notice && (
        <p aria-live="polite" className="mt-3 text-xs leading-5 text-muted-foreground phone:text-sm">
          {notice}
        </p>
      )}

      <div className="mt-3 space-y-4">
        {loading ? (
          <p aria-live="polite" className="text-xs leading-5 text-muted-foreground phone:text-sm">
            Loading Memory…
          </p>
        ) : loadError ? (
          <div className="space-y-2">
            <p role="alert" className="text-xs leading-5 text-destructive phone:text-sm">
              We couldn't load your Memory.
            </p>
            <Button type="button" variant="outline" onClick={() => void onReload()}>
              Retry
            </Button>
          </div>
        ) : items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No saved Memory yet</EmptyTitle>
              <EmptyDescription>
                Add something yourself, import context from another AI, or ask Awesomic in a chat to remember something.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          groups.map((group) => (
            <section key={group.category} aria-labelledby={`memory-group-${group.category}`}>
              <h4 id={`memory-group-${group.category}`} className="text-xs font-medium text-muted-foreground">
                {MEMORY_CATEGORY_LABELS[group.category]}
              </h4>
              <div className="mt-2 divide-y divide-border rounded-lg border border-border">
                {group.items.map((item) =>
                  editingId === item.id ? (
                    <MemoryRowEditor
                      key={item.id}
                      item={item}
                      aggregateRevision={aggregateRevision}
                      onConflict={() => onReload({ silent: true })}
                      onCancel={() => setEditingId(null)}
                      onUpdated={(updatedItem, bytes, limit, revision) => {
                        onChanged(
                          items.map((candidate) => (candidate.id === updatedItem.id ? updatedItem : candidate)),
                          bytes,
                          limit,
                          revision,
                        );
                        setNotice("Memory updated.");
                        setEditingId(null);
                      }}
                    />
                  ) : (
                    <article key={item.id} className="flex items-start gap-2 p-3">
                      <div className="min-w-0 flex-1">
                        <p className="whitespace-pre-wrap break-words text-xs leading-5 text-foreground phone:text-sm">
                          {item.content}
                        </p>
                        <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
                          {memorySourceLabel(item.sourceKind)} · revision {item.revision}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Edit this ${MEMORY_CATEGORY_LABELS[item.category].toLowerCase()} memory`}
                          onClick={() => setEditingId(item.id)}
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Delete this ${MEMORY_CATEGORY_LABELS[item.category].toLowerCase()} memory`}
                          onClick={() => setDeleting(item)}
                        >
                          <TrashIcon />
                        </Button>
                      </div>
                    </article>
                  ),
                )}
              </div>
            </section>
          ))
        )}
      </div>

      <MemoryDeleteDialog
        key={deleting?.id ?? "no-memory-selected"}
        item={deleting}
        aggregateRevision={aggregateRevision}
        onConflict={() => onReload({ silent: true })}
        onClose={() => setDeleting(null)}
        onDeleted={(nextItems, bytes, limit, revision) => {
          onChanged(nextItems, bytes, limit, revision);
          setNotice("Memory deleted.");
          setDeleting(null);
        }}
      />
    </section>
  );
}

function MemoryAddForm({
  onCancel,
  onAdded,
}: {
  onCancel: () => void;
  onAdded: (item: MemoryItem, bytes: number, limit: number, revision: number) => void;
}) {
  const [category, setCategory] = useState<MemoryCategory>("preferences");
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!content.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await createMemory({ category, content });
      onAdded(result.item, result.renderedBytes, result.renderedLimitBytes, result.revision);
    } catch (caught) {
      setError(memoryErrorMessage(caught, "We couldn't add this memory. Your text is still here."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-border p-3">
      <Field>
        <FieldLabel htmlFor="memory-add-category">Category</FieldLabel>
        <Select value={category} onValueChange={(next) => setCategory(next as MemoryCategory)} disabled={saving}>
          <SelectTrigger id="memory-add-category" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MEMORY_CATEGORY_ORDER.map((option) => (
              <SelectItem key={option} value={option}>
                {MEMORY_CATEGORY_LABELS[option]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field className="mt-3" data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor="memory-add-content">What should Awesomic remember?</FieldLabel>
        <Textarea
          id="memory-add-content"
          autoFocus
          className="min-h-24 resize-y"
          placeholder="For example: I prefer dark themes and the Inter font."
          value={content}
          disabled={saving}
          onChange={(event) => setContent(event.target.value)}
          onInput={(event) => setContent(event.currentTarget.value)}
        />
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <div className="mt-3 flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" disabled={!content.trim() || saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

function MemoryRowEditor({
  item,
  aggregateRevision,
  onConflict,
  onCancel,
  onUpdated,
}: {
  item: MemoryItem;
  aggregateRevision: number;
  onConflict: () => Promise<void>;
  onCancel: () => void;
  onUpdated: (item: MemoryItem, bytes: number, limit: number, revision: number) => void;
}) {
  const [content, setContent] = useState(item.content);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicted, setConflicted] = useState(false);

  async function save() {
    if (!content.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await updateMemory(item.id, { content }, aggregateRevision);
      onUpdated(result.item, result.renderedBytes, result.renderedLimitBytes, result.revision);
    } catch (caught) {
      const conflict = memoryErrorMessage(caught, "").startsWith("Memory changed elsewhere");
      setConflicted(conflict);
      if (conflict) await onConflict();
      setError(memoryErrorMessage(caught, "We couldn't update this memory. Your changes are still here."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="p-3">
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={`memory-edit-${item.id}`}>Edit memory</FieldLabel>
        <Textarea
          id={`memory-edit-${item.id}`}
          autoFocus
          className="min-h-24 resize-y"
          value={content}
          disabled={saving}
          onChange={(event) => setContent(event.target.value)}
          onInput={(event) => setContent(event.currentTarget.value)}
        />
        {error && <FieldError>{error}</FieldError>}
        {conflicted && (
          <p className="text-xs leading-5 text-muted-foreground phone:text-sm">
            Latest saved version: <span className="text-foreground">{item.content}</span>
          </p>
        )}
      </Field>
      <div className="mt-3 flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={!content.trim() || content === item.content || saving}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

function MemoryDeleteDialog({
  item,
  aggregateRevision,
  onConflict,
  onClose,
  onDeleted,
}: {
  item: MemoryItem | null;
  aggregateRevision: number;
  onConflict: () => Promise<void>;
  onClose: () => void;
  onDeleted: (items: MemoryItem[], bytes: number, limit: number, revision: number) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirmDelete() {
    if (!item || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const result = await deleteMemory(item.id, aggregateRevision);
      onDeleted(result.items, result.renderedBytes, result.renderedLimitBytes, result.revision);
    } catch (caught) {
      const message = memoryErrorMessage(
        caught,
        "We couldn't confirm deletion. Reload Memory to check, then try again.",
      );
      if (message.startsWith("Memory changed elsewhere")) await onConflict();
      setError(message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog open={Boolean(item)} onOpenChange={(next) => !next && !deleting && onClose()}>
      {/* sm:max-w-md! — .style-mira .cn-dialog-content (0,2,0) beats a bare sm:max-w-md utility. */}
      <DialogContent className="sm:max-w-md!">
        <DialogHeader>
          <DialogTitle>Delete this memory?</DialogTitle>
          <DialogDescription>Awesomic stops using it in new chats. This cannot be undone.</DialogDescription>
        </DialogHeader>
        {item && <p className="whitespace-pre-wrap break-words text-muted-foreground">{item.content}</p>}
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={deleting} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={deleting} onClick={() => void confirmDelete()}>
            {deleting ? "Deleting…" : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
