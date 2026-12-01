import { cn } from "@/components/ui/cn";

/**
 * Everything that moves while the pill opens shares this curve and duration, so
 * the growth reads as one motion instead of a sequence of them.
 */
export const MOBILE_COMPOSER_GROW_CLASS =
  "transition-[min-height,padding] duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:transition-none";

/**
 * Surface of the mobile composer: a single-line pill at rest, a card once the
 * user is writing. Shared so the composer on an outer page and the one inside a
 * chat cannot drift apart in height, radius or padding.
 *
 * The pill does not swap for the card, it grows into it: radius, padding and
 * height travel together on the same curve, which is what makes the tap read as
 * opening rather than replacing.
 */
export function mobileComposerSurfaceClass(collapsed: boolean): string {
  return cn(
    "transition-[border-radius,padding] duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:transition-none",
    // Half the pill's own height rather than `rounded-full`: a radius leaving
    // 9999px reads as round until it finally drops under half the height, so
    // the corners would sit still and then snap square at the very end.
    collapsed ? "flex min-h-13 items-center rounded-[1.625rem] py-0 pl-2 pr-3.5" : "min-h-13 rounded-xl p-2.5",
  );
}

/**
 * A wide phone — an iPhone Duo's inner screen upright, a Pro Max held sideways —
 * has hundreds of pixels to spare beside the composer's icon-only pickers, so
 * they name what is picked there, the way the desktop toolbar does. Regular
 * phones keep the icons: their row is already fitted to the width.
 *
 * The width override is `!` because inside a chat an unlayered phone rule
 * (`[data-chat-settings-row] [data-composer-setting]`, index.css) sizes these
 * buttons as squares, and an unlayered rule outranks any utility.
 */
export const WIDE_PHONE_LABELLED_SETTING_CLASS =
  "phone-wide:w-auto! phone-wide:gap-1.5 phone-wide:px-2.5 phone-landscape-wide:w-auto! phone-landscape-wide:gap-1.5 phone-landscape-wide:px-2.5";

/**
 * The composer's cards (plus, Agent/Human, settings) on a 320px phone: their content at 85%,
 * so they stay in proportion with the composer row, which is already fitted down to that width.
 * `zoom` sits on the card's content, not the card: the card keeps its edge-to-edge width and its
 * anchor math, and nothing inside it anchors a menu, so WebKit's zoomed-box reporting never applies.
 * A text field is zoomed back to full size: iOS zooms the whole page into any field under 16px.
 */
export const PHONE_SE_CARD_CONTENT_CLASS = "max-[340px]:[zoom:0.85] max-[340px]:[&_input]:[zoom:1.18]";

/** Marks the phone composer's surface, so its cards can take its edges. */
export const MOBILE_COMPOSER_SURFACE_ATTR = "data-mobile-composer-surface";

/** Marks the plus button, so its card can find the copy on screen (the layout renders two). */
export const MOBILE_COMPOSER_ADD_ATTR = "data-composer-add-button";

/**
 * The box of the phone composer surface holding `el`, or null outside one: a card anchored here spans
 * the composer exactly — on any width, upright or sideways — instead of guessing from the viewport.
 */
export function composerSurfaceRect(el: Element | null): DOMRect | null {
  return el?.closest(`[${MOBILE_COMPOSER_SURFACE_ATTR}]`)?.getBoundingClientRect() ?? null;
}

/**
 * Where a composer card opens: the composer's left edge and width, at the height of the control
 * that opened it. The control sits in the bottom row, so a long prompt growing the editor above it
 * never pushes the card past the top of the screen; outside a composer surface, the control itself.
 */
export function composerCardAnchorRect(control: Element | null): DOMRect {
  const row = control?.getBoundingClientRect() ?? new DOMRect();
  const surface = composerSurfaceRect(control);
  return surface ? new DOMRect(surface.left, row.top, surface.width, row.height) : row;
}

/** The plus button on screen inside the composer holding `el`. */
export function visibleComposerAddButton(el: Element | null): Element | null {
  const surface = el?.closest(`[${MOBILE_COMPOSER_SURFACE_ATTR}]`);
  return (
    Array.from(surface?.querySelectorAll(`[${MOBILE_COMPOSER_ADD_ATTR}]`) ?? []).find(
      (button) => button.getClientRects().length > 0,
    ) ?? null
  );
}

/**
 * Whether focus already sits in another open card or menu as a card finishes closing. Tapping the plus
 * button while the settings card is open opens the plus card first; handing focus back to the editor then
 * would read as a tap outside the new card and close it too.
 */
export function focusMovedToAnotherCard(focused: Element | null = document.activeElement): boolean {
  return focused?.closest("[data-radix-popper-content-wrapper]") != null;
}

/**
 * Whether a key moves a card list's highlighted row: the keys cmdk navigates with — arrows, Home/End,
 * and its Ctrl+N/J/P/K bindings. Once one is pressed the card shows that row, so Enter never picks an unseen one.
 */
export function movesListHighlight(event: { key: string; ctrlKey: boolean }): boolean {
  if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") return true;
  return event.ctrlKey && ["n", "j", "p", "k"].includes(event.key.toLowerCase());
}
