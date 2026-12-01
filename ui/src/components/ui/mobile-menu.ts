/**
 * Menu rows a finger can hit, the sizing the sidebar's mobile menus already use.
 * Applied from the menu so every row it holds is covered, and every `!` earns
 * its place: the menu primitives style themselves from unlayered CSS, which
 * outranks a plain utility.
 */
export const MOBILE_MENU_CONTENT_CLASS =
  "phone:min-w-44! phone:[&_[role^=menuitem]]:min-h-11! phone:[&_[role^=menuitem]]:gap-3! phone:[&_[role^=menuitem]]:px-3! phone:[&_[role^=menuitem]]:text-base!";

/** A `…` trigger sized for a thumb rather than a cursor. */
export const MOBILE_MENU_TRIGGER_CLASS = "phone:size-10!";
