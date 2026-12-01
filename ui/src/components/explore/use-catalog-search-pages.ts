import { useMemo, useState } from "react";
import { toast } from "sonner";
import { type AppEntry, type EnabledAppsCatalog, getAppsCatalog } from "@/api/apps";

interface MorePages {
  /** The first page these pages continue; a reload brings a new one and these stop counting. */
  base: EnabledAppsCatalog | null;
  apps: AppEntry[];
  cursor: string | null;
  loading: boolean;
}

/**
 * All apps past the first page. A search covers the whole catalog, so it can outgrow one
 * page; Load more appends the next one. Pages fetched for an older first page are ignored.
 */
export function useCatalogSearchPages(firstPage: EnabledAppsCatalog | null, query: string, category: string | null) {
  const [stored, setMore] = useState<MorePages>({ base: null, apps: [], cursor: null, loading: false });
  const more: MorePages =
    stored.base === firstPage
      ? stored
      : { base: firstPage, apps: [], cursor: firstPage?.nextCursor ?? null, loading: false };

  const apps = useMemo(() => {
    // Offset pages can repeat a row when the catalog changes between them.
    const seen = new Set<string>();
    return [...(firstPage?.apps ?? firstPage?.verified ?? []), ...more.apps].filter((app) => {
      if (seen.has(app.toolkit)) return false;
      seen.add(app.toolkit);
      return true;
    });
  }, [firstPage, more.apps]);

  const loadMore = async () => {
    const { base, cursor } = more;
    if (!cursor || more.loading) return;
    setMore({ ...more, loading: true });
    try {
      const page = await getAppsCatalog({ q: query, category, cursor });
      setMore((current) => ({
        base,
        apps: [...(current.base === base ? current.apps : []), ...(page.enabled ? page.apps : [])],
        cursor: page.enabled ? page.nextCursor : null,
        loading: false,
      }));
    } catch {
      setMore((current) => ({ ...current, loading: false }));
      toast.error("Couldn't load more apps");
    }
  };

  return { apps, canLoadMore: more.cursor !== null, loadingMore: more.loading, loadMore };
}
