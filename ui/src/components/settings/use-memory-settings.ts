import { useCallback, useEffect, useState } from "react";
import {
  getMemoryRefreshSettings,
  listMemory,
  type MemoryItem,
  type MemoryRefreshSettings,
  updateMemoryRefreshSettings,
} from "@/api/memory";

export interface MemorySettingsState {
  items: MemoryItem[];
  renderedBytes: number;
  renderedLimitBytes: number;
  aggregateRevision: number;
  refreshSettings: MemoryRefreshSettings | null;
  loading: boolean;
  loadError: boolean;
  onRefreshSettings: (next: MemoryRefreshSettings) => void;
  onReload: (options?: { silent?: boolean }) => Promise<void>;
  onChanged: (items: MemoryItem[], bytes: number, limit: number, revision: number) => void;
}

/** Owned by AccountSettingsPanel so the card and the Memory sub-pages share one copy of the data. */
export function useMemorySettings(): MemorySettingsState {
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [renderedBytes, setRenderedBytes] = useState(0);
  const [renderedLimitBytes, setRenderedLimitBytes] = useState(16 * 1024);
  const [aggregateRevision, setAggregateRevision] = useState(0);
  const [refreshSettings, setRefreshSettings] = useState<MemoryRefreshSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const onReload = useCallback(async (options?: { silent?: boolean }) => {
    // A silent reload keeps the list mounted: the revision-conflict path refreshes underneath an
    // open row editor, and toggling `loading` would unmount it and discard the user's draft.
    if (!options?.silent) setLoading(true);
    setLoadError(false);
    try {
      const [result, refresh] = await Promise.all([listMemory(), getMemoryRefreshSettings()]);
      setItems(result.items);
      setRenderedBytes(result.renderedBytes);
      setRenderedLimitBytes(result.renderedLimitBytes);
      setAggregateRevision(result.revision);
      setRefreshSettings(refresh);
      const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (browserTimezone && browserTimezone !== refresh.timezone) {
        void updateMemoryRefreshSettings({ timezone: browserTimezone })
          .then((synced) =>
            // Take only the field this request owns: the user may have toggled daily refresh while
            // it was in flight, and the response carries the pre-toggle value of `enabled`.
            setRefreshSettings((current) => (current ? { ...current, timezone: synced.timezone } : synced)),
          )
          .catch(() => undefined);
      }
    } catch {
      // A silent refresh backs a conflict retry under an open row editor. Surfacing its failure as
      // the list-level error would unmount that editor and discard the draft it exists to protect.
      if (!options?.silent) setLoadError(true);
    } finally {
      if (!options?.silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void onReload();
  }, [onReload]);

  const onChanged = useCallback((next: MemoryItem[], bytes: number, limit: number, revision: number) => {
    setItems(next);
    setRenderedBytes(bytes);
    setRenderedLimitBytes(limit);
    setAggregateRevision(revision);
  }, []);

  return {
    items,
    renderedBytes,
    renderedLimitBytes,
    aggregateRevision,
    refreshSettings,
    loading,
    loadError,
    onRefreshSettings: setRefreshSettings,
    onReload,
    onChanged,
  };
}
