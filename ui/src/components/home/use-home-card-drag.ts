import { type MouseEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import type { HomeColumn, HomeTask } from "@/api/home";
import { HOME_COLUMNS } from "@/api/home";
import type { HumanMoveOptions } from "@/api/human-task";
import { useFinePointer } from "@/hooks/use-fine-pointer";
import { DROP_ZONE_ATTRIBUTE, usePointerDrag } from "@/hooks/use-pointer-drag";
import { cardDropOutcome, dropEffect, previewOrigin, startsCardDrag } from "@/lib/home-card-drag";

/**
 * Movement before a press on a card becomes a drag. The card is also its link, so a click that
 * shakes a little must still open the task; the shared default (4px) suits small handles.
 */
const CARD_DRAG_THRESHOLD_PX = 8;
/**
 * Where all three columns sit side by side (the board's `lg` grid). Below it the board shows one
 * column at a time and a drag could never reach another one, so a card does not drag there.
 */
export const SIDE_BY_SIDE_COLUMNS_QUERY = "(min-width: 1024px)";
/** How long the preview takes to settle into its column or return to its own. */
const SETTLE_MS = 180;
/** How much longer than its own duration a settle may take before the board moves on anyway. */
const SETTLE_GRACE_MS = 120;
/** The lift a grabbed card's preview gets while it follows the pointer (#2952's preview). */
export const DRAG_PREVIEW_LIFT = "rotate(1deg) scale(1.02)";
/** Marks the landing slot a column renders, so the preview can settle exactly onto it. */
export const LANDING_SLOT_ATTRIBUTE = "data-home-landing-slot";
/** Marks the card's own link, which covers the whole card and so is not one of its controls. */
export const TASK_LINK_ATTRIBUTE = "data-task-link";
/**
 * The card's own controls. A press on one of them keeps that control's click and never starts a
 * drag; the task link is not one of them, because it covers the whole card.
 */
const CARD_CONTROL_SELECTOR = `button, input, textarea, select, [role='menuitem'], a:not([${TASK_LINK_ATTRIBUTE}])`;

export interface HomeCardDragState {
  task: HomeTask;
  over: HomeColumn | null;
  /** The grabbed card's size: the landing slot reserves its height, the preview takes its width. */
  height: number;
  width: number;
  /** Where the preview starts, so it appears exactly over the card that was grabbed. */
  origin: { x: number; y: number };
}

/** The handlers a movable card spreads on itself. */
export interface HomeCardDragSurface {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  /** Swallows the click a drag ends with, so releasing a card never opens it. */
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function placePreview(preview: HTMLElement | null, origin: { x: number; y: number }) {
  if (preview) preview.style.transform = `translate(${origin.x}px, ${origin.y}px) ${DRAG_PREVIEW_LIFT}`;
}

/** Whether a rect is somewhere the customer can see it settle. */
function onScreen(rect: DOMRect): boolean {
  return rect.width > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
}

/**
 * Moves the preview onto `target` and resolves when it is there; a target off screen (a column
 * scrolled away, a card the board re-rendered away) fades the preview out instead. Instant with
 * reduced motion.
 */
async function settlePreview(preview: HTMLElement | null, target: DOMRect | null) {
  if (!preview || prefersReducedMotion() || document.visibilityState === "hidden") return;
  const animation =
    !target || !onScreen(target)
      ? preview.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SETTLE_MS, fill: "forwards" })
      : preview.animate(
          [{ transform: preview.style.transform }, { transform: `translate(${target.left}px, ${target.top}px)` }],
          { duration: SETTLE_MS, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" },
        );
  // A tab hidden mid-settle pauses its animations; the board must never wait on one to move on.
  await Promise.race([
    animation.finished.catch(() => {}),
    new Promise((resolve) => window.setTimeout(resolve, SETTLE_MS + SETTLE_GRACE_MS)),
  ]);
}

/**
 * Dragging a movable My Tasks card from anywhere on it.
 *
 * Only a fine pointer (mouse, trackpad, pen) makes the card a drag surface, and a touch press on
 * a hybrid device never starts one: a finger on the board scrolls it, and "Move to" in the card
 * menu is the touch and keyboard path. While dragging, a lifted preview follows the pointer and
 * the target column shows a landing slot. On release the preview settles into that slot before
 * the move is requested, or returns to the card's own column when the drop does not land, so the
 * card never jumps. Which moves are allowed is unchanged: the same `onMove` decides, and a
 * refused column still reports its reason.
 */
export function useHomeCardDrag(input: {
  moveOptions: Record<string, HumanMoveOptions | null>;
  onMove: (task: HomeTask, column: HomeColumn) => void;
}) {
  const finePointer = useFinePointer();
  const [dragging, setDragging] = useState<HomeCardDragState | null>(null);
  const gesture = useRef<{
    task: HomeTask;
    card: HTMLElement;
    grab: { x: number; y: number };
    dropped: HomeColumn | null;
  } | null>(null);
  const preview = useRef<HTMLElement | null>(null);
  const settling = useRef(false);
  // The last card that landed, so a move the server then refuses can bring it back gently.
  const [landed, setLanded] = useState<{ taskId: string; column: HomeColumn } | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gesture.current = null;
    };
  }, []);

  const finish = useCallback(async () => {
    const current = gesture.current;
    gesture.current = null;
    if (!current) {
      setDragging(null);
      return;
    }
    settling.current = true;
    const { task, card, dropped } = current;
    const outcome = cardDropOutcome(
      task.column,
      dropped,
      dropped ? inputRef.current.moveOptions[task.id]?.[dropped] : null,
    );
    const slot =
      outcome === "land" && dropped
        ? document.querySelector(
            `[${DROP_ZONE_ATTRIBUTE}="${HOME_COLUMNS.indexOf(dropped)}"] [${LANDING_SLOT_ATTRIBUTE}]`,
          )
        : null;
    const target = slot ?? (card.isConnected ? card : null);
    await settlePreview(preview.current, target?.getBoundingClientRect() ?? null);
    settling.current = false;
    if (!mounted.current) return;
    setDragging(null);
    const effect = dropEffect(outcome);
    setLanded(effect.landed && dropped ? { taskId: task.id, column: dropped } : null);
    if (effect.requestMove && dropped) inputRef.current.onMove(task, dropped);
  }, []);

  const dragHandlersFor = usePointerDrag({
    thresholdPx: CARD_DRAG_THRESHOLD_PX,
    // A card sits on an ordinary page: a press must still reach "click outside" listeners.
    stopPressPropagation: false,
    onStart: (_index, point) => {
      const current = gesture.current;
      if (!current) return;
      const rect = current.card.getBoundingClientRect();
      setLanded(null);
      setDragging({
        task: current.task,
        over: null,
        height: rect.height,
        width: rect.width,
        origin: previewOrigin(current.grab, point),
      });
    },
    onOver: (index, point) => {
      const current = gesture.current;
      if (!current) return;
      placePreview(preview.current, previewOrigin(current.grab, point));
      const over = index === null ? null : (HOME_COLUMNS[index] ?? null);
      setDragging((state) => (state && state.over !== over ? { ...state, over } : state));
    },
    onDrop: (index) => {
      if (gesture.current) gesture.current.dropped = HOME_COLUMNS[index] ?? null;
    },
    onEnd: () => {
      void finish();
    },
  });

  /** Pointer handlers for one movable card, or null where the pointer is coarse (touch scrolls). */
  const dragSurfaceFor = useCallback(
    (task: HomeTask): HomeCardDragSurface | null => {
      if (!finePointer) return null;
      const handlers = dragHandlersFor(0);
      return {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          if (settling.current || gesture.current || event.button !== 0) return;
          // React bubbles events through portals: a press inside the card's open menu or tooltip
          // reaches the card too, and must not drag it.
          if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
          const onControl = event.target instanceof Element && event.target.closest(CARD_CONTROL_SELECTOR) !== null;
          if (!startsCardDrag({ pointerType: event.pointerType, onControl })) return;
          if (window.matchMedia?.(SIDE_BY_SIDE_COLUMNS_QUERY).matches === false) return;
          const card = event.currentTarget;
          const rect = card.getBoundingClientRect();
          gesture.current = {
            task,
            card,
            grab: { x: event.clientX - rect.left, y: event.clientY - rect.top },
            dropped: null,
          };
          handlers.handleProps.onPointerDown(event);
        },
        onClickCapture: handlers.suppressDragClick,
      };
    },
    [dragHandlersFor, finePointer],
  );

  /** The preview element, positioned on mount and moved by the hook as the pointer moves. */
  const previewRef = useCallback((element: HTMLElement | null) => {
    preview.current = element;
  }, []);

  const clearLanded = useCallback(() => setLanded(null), []);

  return { dragging, dragSurfaceFor, previewRef, landed, clearLanded };
}
