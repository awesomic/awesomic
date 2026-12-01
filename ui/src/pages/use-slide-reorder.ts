import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { readFile, writeFile } from "@/api/cwd-files";
import type { PreviewNavigation, PreviewNavigationEntry } from "@/lib/preview-navigation";
import {
  parseSlideOrderSidecar,
  reconcileSlideOrder,
  type SlideReorderResult,
  serializeSlideOrderSidecar,
  slideOrderSidecarPath,
} from "@/lib/slide-reorder";

const EMPTY_SLIDE_ORDER: readonly string[] = [];

interface UseSlideReorderOptions {
  sessionId: string | null;
  navigation: PreviewNavigation | null;
  enabled: boolean;
}

/** Owns session-scoped slide-order loading, reconciliation, optimistic updates, and persistence. */
export function useSlideReorder({ sessionId, navigation, enabled }: UseSlideReorderOptions): {
  orderedPaths: readonly string[];
  canReorder: boolean;
  saving: boolean;
  reorder: (entries: readonly PreviewNavigationEntry[]) => Promise<SlideReorderResult>;
} {
  const bundleRoot = navigation?.kind === "slide" ? navigation.bundleRoot : "";
  const orderKey = sessionId && navigation?.kind === "slide" ? `${sessionId}\n${bundleRoot}` : null;
  const [state, setState] = useState<{ key: string; paths: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const inFlightRef = useRef(false);
  const loadedKeyRef = useRef<string | null>(null);
  const availablePathsRef = useRef<{ key: string; paths: string[] } | null>(null);

  const orderedPaths = orderKey && state?.key === orderKey ? state.paths : EMPTY_SLIDE_ORDER;
  const canReorder = Boolean(orderKey && enabled && !loading);

  useEffect(() => {
    if (!sessionId || navigation?.kind !== "slide" || !orderKey) {
      setState(null);
      loadedKeyRef.current = null;
      availablePathsRef.current = null;
      setLoading(false);
      return;
    }
    const available = navigation.entries.map((entry) => entry.path);
    const sidecarPath = slideOrderSidecarPath(bundleRoot);
    availablePathsRef.current = { key: orderKey, paths: available };
    if (loadedKeyRef.current !== orderKey) {
      loadedKeyRef.current = orderKey;
      setState({ key: orderKey, paths: available });
      setLoading(true);
      void readFile(sessionId, sidecarPath)
        .then(async ({ blob }) => {
          const currentAvailable = availablePathsRef.current;
          return parseSlideOrderSidecar(
            await blob.text(),
            currentAvailable?.key === orderKey ? currentAvailable.paths : available,
            bundleRoot,
          );
        })
        .then((paths) => {
          if (loadedKeyRef.current === orderKey) {
            setState({ key: orderKey, paths });
            setLoading(false);
          }
        })
        .catch((error: unknown) => {
          if (loadedKeyRef.current === orderKey) setLoading(false);
          if (!(error instanceof Error && error.message.includes("404"))) {
            console.warn("[useSlideReorder] failed to load slide order", error);
          }
        });
      return;
    }
    setState((current) => {
      if (current?.key !== orderKey) return { key: orderKey, paths: available };
      const paths = reconcileSlideOrder(current.paths, available);
      return paths.length === current.paths.length && paths.every((path, index) => path === current.paths[index])
        ? current
        : { key: orderKey, paths };
    });
  }, [bundleRoot, navigation, orderKey, sessionId]);

  const reorder = useCallback(
    async (entries: readonly PreviewNavigationEntry[]): Promise<SlideReorderResult> => {
      if (!sessionId || !orderKey || !canReorder || inFlightRef.current) return "ignored";
      const previousPaths = orderedPaths;
      const nextPaths = entries.map((entry) => entry.path);
      setState({ key: orderKey, paths: nextPaths });
      inFlightRef.current = true;
      setSaving(true);
      try {
        const persist = async () => {
          await writeFile(
            sessionId,
            slideOrderSidecarPath(bundleRoot),
            serializeSlideOrderSidecar(nextPaths, bundleRoot),
          );
        };
        if (navigator.locks) {
          await navigator.locks.request(`somic-slide-order:${sessionId}:${bundleRoot}`, persist);
        } else await persist();
        if (loadedKeyRef.current !== orderKey) return "ignored";
        toast.success("Slide order saved");
        return "saved";
      } catch (error) {
        if (loadedKeyRef.current !== orderKey) return "ignored";
        setState({ key: orderKey, paths: [...previousPaths] });
        toast.error("Couldn't save slide order");
        console.warn("[useSlideReorder] failed to persist slide order", error);
        return "reverted";
      } finally {
        inFlightRef.current = false;
        setSaving(false);
      }
    },
    [bundleRoot, canReorder, orderKey, orderedPaths, sessionId],
  );

  return { orderedPaths, canReorder, saving, reorder };
}
