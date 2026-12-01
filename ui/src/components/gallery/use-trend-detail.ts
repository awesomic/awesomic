import { useCallback, useEffect, useState } from "react";
import { ApiError } from "@/api/client";
import { fetchAll, fetchGalleryItem, fetchGalleryItemFiles, fetchMySubmission, type GalleryItem } from "@/api/gallery";
import type { TrendFilesState } from "@/components/gallery/TrendFilesSection";
import { useAuthStore } from "@/stores/auth-store";
import { useGalleryStore } from "@/stores/gallery-store";

/** A refusal that means "not for you / not public", as opposed to a failure worth retrying. */
function isNotAvailable(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
}

type Settled =
  | { id: string; status: "ready"; item: GalleryItem; own: boolean }
  | { id: string; status: "missing" }
  | { id: string; status: "error" };

interface TrendDetailItem {
  item: GalleryItem | null;
  /** Loaded through the owner/admin route: the viewer manages this trend. */
  ownerView: boolean;
  status: "loading" | "ready" | "missing" | "error";
  retry: () => void;
}

/**
 * One trend for the detail page. The public route answers for published trends; when it
 * refuses, a signed-in owner or admin falls back to their managed view, so an unpublished
 * submission still opens for the person reviewing it.
 */
export function useTrendDetailItem(itemId: string | undefined, handoff?: GalleryItem): TrendDetailItem {
  const userRole = useAuthStore((state) => state.user?.role);
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const cachedItem = useGalleryStore((state) => state.items.find((candidate) => candidate.id === itemId));
  const [settled, setSettled] = useState<Settled | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setSettled(null);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!itemId) return;
    let active = true;
    // `attempt` re-runs this after Retry.
    void attempt;
    fetchGalleryItem(itemId)
      .then((res): Settled => ({ id: itemId, status: "ready", item: res.item, own: false }))
      .catch(async (publicError): Promise<Settled> => {
        if (!isNotAvailable(publicError)) return { id: itemId, status: "error" };
        if (!signedIn) return { id: itemId, status: "missing" };
        try {
          if (userRole === "admin") {
            const managed = (await fetchAll()).items.find((candidate) => candidate.id === itemId);
            return managed
              ? { id: itemId, status: "ready", item: managed, own: true }
              : { id: itemId, status: "missing" };
          }
          return { id: itemId, status: "ready", item: (await fetchMySubmission(itemId)).item, own: true };
        } catch (managedError) {
          return isNotAvailable(managedError) ? { id: itemId, status: "missing" } : { id: itemId, status: "error" };
        }
      })
      .then((result) => {
        if (active) setSettled(result);
      });
    return () => {
      active = false;
    };
  }, [attempt, itemId, signedIn, userRole]);

  const current = settled?.id === itemId ? settled : null;
  const handedOff = handoff?.id === itemId ? handoff : undefined;
  if (current?.status === "ready") return { item: current.item, ownerView: current.own, status: "ready", retry };
  // A card hands over the item it showed, so the page paints at once while the fetch settles.
  const early = handedOff ?? cachedItem ?? null;
  if (current) return { item: null, ownerView: false, status: current.status, retry };
  return { item: early, ownerView: Boolean(handedOff), status: early ? "ready" : "loading", retry };
}

/**
 * The file list (names, sizes, kinds — never bytes). A managed view of a pending submission
 * lists its newest ready copy (the one the preview opens); with no copy the list is empty.
 */
export function useTrendFiles(
  item: GalleryItem | null,
  access: "public" | "owner" | "admin" | undefined,
): { state: TrendFilesState; retry: () => void } {
  const itemId = item?.id;
  const [result, setResult] = useState<{ key: string; state: TrendFilesState } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const key = `${itemId}:${access}:${attempt}`;

  useEffect(() => {
    if (!itemId || access === undefined) return;
    let active = true;
    fetchGalleryItemFiles(itemId, access)
      .then((response): TrendFilesState => ({ status: "ready", response }))
      .catch((error): TrendFilesState => (isNotAvailable(error) ? { status: "unavailable" } : { status: "error" }))
      .then((state) => {
        if (active) setResult({ key, state });
      });
    return () => {
      active = false;
    };
  }, [access, itemId, key]);

  return { state: result?.key === key ? result.state : { status: "loading" }, retry };
}
