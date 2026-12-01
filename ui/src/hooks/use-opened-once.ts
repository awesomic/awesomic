import { useState } from "react";

/**
 * Whether `open` has ever been true. Lets an overlay mount the first time it
 * opens — not before, and never unmounting after, so its closing animation
 * still plays. For overlays repeated per row of a long list.
 */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}
