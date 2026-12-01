// The new-chat composer over the full-bleed /new photo: translucent glass and toolbar ink tuned to
// that photo. Owned here, next to the composer, so its controls and these selectors change
// together; a page only switches it on.
const PHOTO_GLASS_CLASS =
  "border-white/45 bg-white/40! shadow-none backdrop-blur-md transition-[background-color,border-color] duration-200 hover:border-white/70 hover:bg-white/80! focus-within:border-white/70 focus-within:bg-white/80! [&_[data-prompt-composer-editor]]:text-base [&_span:has(+_[data-prompt-composer-editor])]:text-base";

// In the phone layout the placeholder is 50% black until the prompt is focused (wider layouts keep
// the grey). The outlined toolbar pickers keep a 10% black border at every width, at rest and while
// typing (an open picker keeps its own treatment). In the phone layout, where the toolbar sits on the
// photo's grass, the idle composer takes a slightly darker glass (25% white fill), white ink on the
// toolbar controls and a 30% white outline on the pickers; the Talent picker (Best match) drops its
// grey fill for that same outline. Elsewhere (wider layouts, or a phone while typing) it drops the grey
// fill for the project picker's 10% black outline and input fill, so the toolbar pickers read as one set;
// the phone idle rules above are more specific and win while the prompt is not focused. Send keeps its own fill. `!` because the shell's own focus/hover
// glass and the Mira button variants would win otherwise. The project and Talent pickers are matched
// by their `data-composer-project` and `data-composer-talent` hooks, not by their labels, so copy
// edits cannot drop the styling.
const PHOTO_INK_CLASS =
  "[&_[data-composer-toolbar]_button[data-composer-talent]:not([data-state=open],[aria-expanded=true])]:border-black/10! [&_[data-composer-toolbar]_button[data-composer-talent]:not([data-state=open],[aria-expanded=true],:hover)]:bg-input/20! phone:[&:not(:has([data-prompt-composer-editor]:focus))_[data-composer-toolbar]_button[data-variant=ghost][data-composer-talent]:not([data-state=open],[aria-expanded=true])]:border-white/30! phone:[&:not(:has([data-prompt-composer-editor]:focus))_[data-composer-toolbar]_button[data-variant=ghost][data-composer-talent]:not([data-state=open],[aria-expanded=true])]:bg-transparent! phone:[&:not(:has([data-prompt-composer-editor]:focus))]:bg-white/25! phone:[&:not(:has([data-prompt-composer-editor]:focus))_[data-composer-toolbar]_button:is([data-variant=outline],[data-variant=ghost],[data-slot=select-trigger],[data-slot=popover-trigger],[data-composer-project],.border):not([data-variant=default],[data-state=open],[aria-expanded=true])]:text-white! phone:[&:not(:has([data-prompt-composer-editor]:focus))_[data-composer-toolbar]_button:is([data-variant=outline],[data-variant=ghost],[data-slot=select-trigger],[data-slot=popover-trigger],[data-composer-project],.border):not([data-variant=default],[data-state=open],[aria-expanded=true])_svg]:text-white! phone:[&:not(:has([data-prompt-composer-editor]:focus))_[data-composer-toolbar]_button:is([data-variant=outline],[data-slot=select-trigger],[data-slot=popover-trigger],[data-composer-project],.border):not([data-variant=default],.border-transparent,[data-state=open])]:border-white/30! phone:[&:not(:has([data-prompt-composer-editor]:focus))_span:has(+_[data-prompt-composer-editor])]:text-black/50! [&_[data-composer-toolbar]_button:is([data-variant=outline],[data-slot=select-trigger],[data-slot=popover-trigger],[data-composer-project],.border):not([data-variant=default],.border-transparent,[data-state=open])]:border-black/10!";

export const COMPOSER_ON_PHOTO_CLASS = `${PHOTO_GLASS_CLASS} ${PHOTO_INK_CLASS}`;
