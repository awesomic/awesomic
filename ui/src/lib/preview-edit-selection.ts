/**
 * Capability model for the visual-editor panel (§52).
 *
 * The panel composes by element *capability*, not by a fixed per-type layout:
 * anything with text gets a Typography group; every box gets an Appearance group.
 */

export type EditCapability = "typography" | "appearance";

/**
 * Which capability groups apply to the selected element. Typography only when the
 * element carries text; appearance always (every box has a background/box model).
 */
export function capabilitiesFor(text: string | null | undefined): EditCapability[] {
  const caps: EditCapability[] = [];
  if (text != null && text.trim().length > 0) caps.push("typography");
  caps.push("appearance");
  return caps;
}
