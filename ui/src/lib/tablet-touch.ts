/**
 * Touch sizing for page controls on a tablet (an iPad, any orientation).
 *
 * Every class here is gated on `not-phone:pointer-coarse:` — a finger on a
 * screen wider than a phone — so a desktop with a mouse or trackpad keeps
 * Mira's compact cursor sizes at every window width, and a phone keeps its own
 * sizing (`styles/mira-phone.css`). Mira's size rules are unlayered, so the
 * overrides carry `!` to outrank them.
 *
 * Kept as literal class strings so Tailwind's scanner sees them.
 */

/** An icon button (row "…", star, toolbar icon) grows to a 40px square. */
export const TABLET_TOUCH_ICON_BUTTON = "not-phone:pointer-coarse:size-10!";

/** A text button or segment grows to 40px tall with a 14px label; width follows its label. */
export const TABLET_TOUCH_BUTTON =
  "not-phone:pointer-coarse:h-10! not-phone:pointer-coarse:px-3! not-phone:pointer-coarse:text-sm!";

/**
 * A dense panel (a settings section, the project's Files toolbar and rows) whose many
 * buttons, toggles and tabs each reach a 40px target, the same as the fields the touch theme
 * already grew to 40px beside them (Mira's cursor sizes are 24-28px). `min-h`/`min-w` rather than a
 * height, so a button that lays itself out as a taller row keeps its own size. Goes on
 * the panel's container.
 */
export const TABLET_TOUCH_PANEL_CONTROLS =
  "not-phone:pointer-coarse:[&_:is([data-slot=button],[data-slot=toggle-group-item],[data-slot=tabs-trigger]):not([data-variant=link])]:min-h-10 not-phone:pointer-coarse:[&_:is([data-slot=button][data-size^=icon],[data-slot=toggle-group-item])]:min-w-10 not-phone:pointer-coarse:[&_[data-slot=button][data-size=xs]]:text-xs!";

/** A hover-only reveal shows outright, since a finger cannot hover. */
export const TABLET_TOUCH_REVEAL = "not-phone:pointer-coarse:opacity-100";

/**
 * A desktop toolbar under a finger. The desktop shell's toolbars are tuned for a
 * cursor — 28px icon buttons, 24px chips — and an iPad (any touch screen past
 * phone width) keeps that shell. Put on a toolbar's container, this lifts every
 * button inside it, whoever renders it, to at least a 40px tap with a 16px glyph.
 * A mouse keeps the dense row exactly as it was, and a phone, whose chrome is its
 * own, is left alone. `min-*` rather than `size-*` so a labelled button keeps
 * its width and a caller's `h-7!` gives way without a fight; important so the
 * unlayered Mira button sizes (`min-h-9` on Send) give way too.
 */
export const TABLET_TOUCH_TOOLBAR =
  "not-phone:pointer-coarse:[&_button]:min-h-10! not-phone:pointer-coarse:[&_button]:min-w-10! not-phone:pointer-coarse:[&_button_svg]:size-4";
