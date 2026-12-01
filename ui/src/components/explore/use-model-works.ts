import { type RefCallback, useCallback, useEffect, useState } from "react";
import { fetchPublished, type GalleryItem } from "@/api/gallery";

export const MODEL_WORKS_LIMIT = 3;
const MAX_CONCURRENT = 3;
/** Cached works go stale after five minutes so a long session picks up new trends. */
export const MODEL_WORKS_TTL_MS = 5 * 60 * 1000;

interface ModelWorks {
  items: GalleryItem[];
  loading: boolean;
  /** Attach to the block; works load once it scrolls near the viewport. */
  ref: RefCallback<HTMLElement>;
}

let active = 0;
const waiting: Array<() => void> = [];
const cache = new Map<string, { at: number; pending: Promise<GalleryItem[]> }>();

export function runLimited<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          waiting.shift()?.();
        });
    };
    if (active < MAX_CONCURRENT) start();
    else waiting.push(start);
  });
}

/** Up to three published trends made with a model; shared per model id, failures read as "no works". */
export function loadModelWorks(modelId: string, now: number = Date.now()): Promise<GalleryItem[]> {
  const cached = cache.get(modelId);
  if (cached && now - cached.at < MODEL_WORKS_TTL_MS) return cached.pending;
  const pending = runLimited(() => fetchPublished({ model: modelId, limit: MODEL_WORKS_LIMIT })).then(
    (response) => response.items.slice(0, MODEL_WORKS_LIMIT),
    () => {
      if (cache.get(modelId)?.pending === pending) cache.delete(modelId);
      return [];
    },
  );
  cache.set(modelId, { at: now, pending });
  return pending;
}

export function useModelWorks(modelId: string): ModelWorks {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [state, setState] = useState<{ id: string; items: GalleryItem[] } | null>(null);
  const ref = useCallback<RefCallback<HTMLElement>>((element) => setNode(element), []);

  useEffect(() => {
    if (visible || !node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void loadModelWorks(modelId).then((items) => {
      if (!cancelled) setState({ id: modelId, items });
    });
    return () => {
      cancelled = true;
    };
  }, [modelId, visible]);

  const settled = state?.id === modelId;
  return { items: settled ? state.items : [], loading: !settled, ref };
}
