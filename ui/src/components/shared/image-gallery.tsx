import {
  createContext,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { type ImageViewerItem, ImageViewerModal } from "./image-viewer-modal";
import { releasePublicationObjectUrl, retainPublicationObjectUrl } from "./publication-object-urls";

function groupUrls(group: GalleryGroup): Set<string> {
  return new Set(group.items.flatMap((item) => [item.url, item.openInNewTabUrl].filter((url): url is string => !!url)));
}

function removeGroup(groups: Map<string, GalleryGroup>, key: string): void {
  const group = groups.get(key);
  if (!group) return;
  for (const url of groupUrls(group)) releasePublicationObjectUrl(url);
  groups.delete(key);
}

interface GalleryGroup {
  anchor: RefObject<HTMLElement | null>;
  items: readonly ImageViewerItem[];
  /** The history row the card sits in, when it sits in a windowed history. */
  row: GalleryRow | null;
  /** False once a history card scrolled out of the window: its images stay listed. */
  mounted: boolean;
  /** Registration order, which orders a row's cards among themselves. */
  sequence: number;
}

interface GalleryApi {
  setGroup: (key: string, group: GalleryGroup | null) => void;
  open: (id: string) => void;
  /** The history's rows changed (one deleted, a page loaded): an open viewer lists again. */
  rowsChanged: () => void;
}

/**
 * A row of a windowed history: its id, and where it sits in the whole loaded
 * history right now (`-1` once it is no longer there). Rows outside the window
 * are unmounted, so the gallery orders and keeps their cards by this, not by
 * the page.
 */
export interface GalleryRow {
  rowId: string;
  position: (rowId: string) => number;
}

// `Node.DOCUMENT_POSITION_FOLLOWING`, spelled out so ordering needs no global `Node`.
const DOCUMENT_POSITION_FOLLOWING = 4;

const ImageGalleryContext = createContext<GalleryApi | null>(null);
const GalleryRowContext = createContext<GalleryRow | null>(null);

/** Cards below this belong to `row` of a windowed history. */
export const ImageGalleryRow = GalleryRowContext.Provider;

function byPageOrder(a: GalleryGroup, b: GalleryGroup): number {
  const left = a.anchor.current;
  const right = b.anchor.current;
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  if (left === right) return 0;
  return left.compareDocumentPosition(right) & DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

interface GalleryList {
  items: ImageViewerItem[];
  /** A card's registered image id to its id in the list. */
  listedId: Map<string, string>;
}

/**
 * Every listed image, in conversation order: history cards by their row's place
 * in the loaded history (mounted or not), then the rest in on-screen order.
 * A history image is listed by its row, its card's place among the row's cards
 * and its own id, which a row that scrolls out and back in keeps, so an open
 * viewer stays on it. Excludes the cards of rows that left the history.
 */
function listImages(groups: Map<string, GalleryGroup>): GalleryList {
  const history: { key: string; group: GalleryGroup; position: number }[] = [];
  const rest: { key: string; group: GalleryGroup }[] = [];
  for (const [key, group] of groups) {
    if (!group.row) {
      rest.push({ key, group });
      continue;
    }
    const position = group.row.position(group.row.rowId);
    if (position < 0) continue;
    history.push({ key, group, position });
  }
  history.sort((a, b) => a.position - b.position || a.group.sequence - b.group.sequence);
  rest.sort((a, b) => byPageOrder(a.group, b.group));
  const items: ImageViewerItem[] = [];
  const listedId = new Map<string, string>();
  const cardsInRow = new Map<string, number>();
  for (const { key, group } of [...history, ...rest]) {
    const rowId = group.row?.rowId;
    const card = rowId === undefined ? 0 : (cardsInRow.get(rowId) ?? 0);
    if (rowId !== undefined) cardsInRow.set(rowId, card + 1);
    for (const item of group.items) {
      // Registered ids are `<card key>:<image id>`; a history image is listed as `<row>#<card>:<image id>`.
      const id = rowId === undefined ? item.id : `${rowId}#${card}:${item.id.slice(key.length + 1)}`;
      listedId.set(item.id, id);
      items.push({ ...item, id });
    }
  }
  return { items, listedId };
}

/**
 * The gallery rows of a windowed history, one stable object per row id, whose
 * `position` always reads the current `rowIds`.
 */
export function useGalleryRows(rowIds: readonly string[]): (rowId: string) => GalleryRow {
  const gallery = useContext(ImageGalleryContext);
  const positions = useMemo(() => new Map(rowIds.map((id, index) => [id, index])), [rowIds]);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  useEffect(() => gallery?.rowsChanged(), [gallery, positions]);
  const rowsRef = useRef(new Map<string, GalleryRow>());
  return useCallback((rowId: string) => {
    let row = rowsRef.current.get(rowId);
    if (!row) {
      row = { rowId, position: (id) => positionsRef.current.get(id) ?? -1 };
      rowsRef.current.set(rowId, row);
    }
    return row;
  }, []);
}

/**
 * One image viewer for a whole page. Every image card inside registers its images through
 * `useImageGallery`; opening any of them pages through all of them in conversation order.
 */
export function ImageGalleryProvider({ children }: { children: ReactNode }): ReactElement {
  const groupsRef = useRef(new Map<string, GalleryGroup>());
  const sequenceRef = useRef(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const openIdRef = useRef(openId);
  openIdRef.current = openId;
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(
    () => () => {
      for (const key of groupsRef.current.keys()) removeGroup(groupsRef.current, key);
    },
    [],
  );

  const api = useMemo<GalleryApi>(
    () => ({
      setGroup(key, group) {
        const groups = groupsRef.current;
        const existing = groups.get(key);
        if (group) {
          if (!existing && group.row) {
            // The row is on the page again: the copies kept while it was scrolled out give way to it.
            for (const [other, kept] of groups) {
              if (!kept.mounted && kept.row?.rowId === group.row.rowId) removeGroup(groups, other);
            }
          }
          const previousUrls = existing ? groupUrls(existing) : new Set<string>();
          const nextUrls = groupUrls(group);
          for (const url of nextUrls) if (!previousUrls.has(url)) retainPublicationObjectUrl(url);
          for (const url of previousUrls) if (!nextUrls.has(url)) releasePublicationObjectUrl(url);
          groups.set(key, { ...group, sequence: existing?.sequence ?? sequenceRef.current++ });
        } else if (existing?.row) {
          // Scrolled out of the window: its images stay listed in their row's place.
          existing.mounted = false;
        } else {
          removeGroup(groups, key);
        }
        // Only an open viewer shows the list; a closed one reads it fresh when it opens.
        if (openIdRef.current) refresh();
      },
      open(id) {
        setOpenId(listImages(groupsRef.current).listedId.get(id) ?? null);
      },
      rowsChanged() {
        for (const [key, group] of groupsRef.current) {
          if (group.row && group.row.position(group.row.rowId) < 0) removeGroup(groupsRef.current, key);
        }
        if (openIdRef.current) refresh();
      },
    }),
    [],
  );

  const items = openId ? listImages(groupsRef.current).items : [];
  const index = openId ? items.findIndex((item) => item.id === openId) : -1;

  // The open image's card left the conversation (a deleted message): close rather than show a stranger.
  useEffect(() => {
    if (openId && index < 0) setOpenId(null);
  }, [index, openId]);

  return (
    <ImageGalleryContext.Provider value={api}>
      {children}
      {openId && index >= 0 ? (
        <ImageViewerModal
          items={items}
          index={index}
          onIndexChange={(next) => setOpenId(items[next]?.id ?? null)}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </ImageGalleryContext.Provider>
  );
}

function groupSignature(items: readonly ImageViewerItem[]): string {
  return JSON.stringify(
    items.map((item) => [item.id, item.url, item.name, item.alt, item.downloadUrl, item.openInNewTabUrl, item.status]),
  );
}

interface ImageGalleryHandle {
  /** Opens the viewer on one of this card's images (by `ImageViewerItem.id`). */
  open: (id: string) => void;
  /** The card's own viewer when no page gallery is mounted; render it anywhere in the card. */
  viewer: ReactElement | null;
}

/**
 * Registers a card's images with the page gallery, ordered by `anchorRef`'s place on the page.
 * Outside an `ImageGalleryProvider` the card gets its own viewer over just its images.
 */
export function useImageGallery(
  items: readonly ImageViewerItem[],
  anchorRef: RefObject<HTMLElement | null>,
): ImageGalleryHandle {
  const gallery = useContext(ImageGalleryContext);
  const row = useContext(GalleryRowContext);
  const key = useId();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const signature = groupSignature(items);

  /**
   * The items as the page gallery sees them. Ids are namespaced by this card, so the same image
   * shown in two messages stays two distinct stops. The trigger resolves against the latest render,
   * since the group is only re-registered when the signature changes.
   */
  const registerGroup = useCallback(() => {
    const latest = (id: string) => itemsRef.current.find((item) => item.id === id);
    gallery?.setGroup(key, {
      anchor: anchorRef,
      row,
      mounted: true,
      sequence: 0,
      items: itemsRef.current.map((item) => ({
        ...item,
        id: `${key}:${item.id}`,
        trigger: () => latest(item.id)?.trigger?.() ?? null,
      })),
    });
  }, [anchorRef, gallery, key, row]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands in for the items' content.
  useEffect(registerGroup, [registerGroup, signature]);
  useEffect(() => () => gallery?.setGroup(key, null), [gallery, key]);

  const [localOpenId, setLocalOpenId] = useState<string | null>(null);
  const open = useCallback(
    (id: string) => {
      if (gallery) {
        // Register first so an image clicked in the same tick as it appeared is already listed.
        registerGroup();
        gallery.open(`${key}:${id}`);
      } else {
        setLocalOpenId(id);
      }
    },
    [gallery, key, registerGroup],
  );

  const localIndex = localOpenId ? items.findIndex((item) => item.id === localOpenId) : -1;
  const viewer =
    !gallery && localIndex >= 0 ? (
      <ImageViewerModal
        items={items}
        index={localIndex}
        onIndexChange={(next) => setLocalOpenId(items[next]?.id ?? null)}
        onClose={() => setLocalOpenId(null)}
      />
    ) : null;

  return { open, viewer };
}
