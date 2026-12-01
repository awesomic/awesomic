/**
 * What tapping a /new starter badge does. A new badge fills its prompt and reads as pressed.
 * Tapping the pressed badge again un-presses it, and empties the prompt only while it still holds
 * the untouched template, so a brief written into it survives, whether it was typed, dictated or
 * pasted. `currentPrompt` is the composer's saved draft text at the moment of the tap.
 */
export function resolveStarterPick({
  starterId,
  selectedStarterId,
  pickedPrompt,
  currentPrompt,
}: {
  starterId: string;
  selectedStarterId: string | null;
  pickedPrompt: string | null;
  currentPrompt: string;
}): { selected: boolean; fill: "starter" | "empty" | "keep" } {
  if (starterId !== selectedStarterId) return { selected: true, fill: "starter" };
  const untouched = pickedPrompt !== null && currentPrompt.trim() === pickedPrompt.trim();
  return { selected: false, fill: untouched ? "empty" : "keep" };
}
