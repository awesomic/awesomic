/** What a settings form's Save row tells the person, so a disabled Save is never left unexplained. */
export type SettingsSaveStatus = "saving" | "unsaved" | "saved" | "clean";

export const SAVE_STATUS_LABELS: Record<SettingsSaveStatus, string> = {
  saving: "Saving…",
  unsaved: "Unsaved changes",
  saved: "Saved",
  clean: "No changes to save",
};

/** `saved`: this form finished a save since it opened; it shows until the next edit. */
export function settingsSaveStatus({
  dirty,
  saving,
  saved,
}: {
  dirty: boolean;
  saving: boolean;
  saved: boolean;
}): SettingsSaveStatus {
  if (saving) return "saving";
  if (dirty) return "unsaved";
  return saved ? "saved" : "clean";
}
