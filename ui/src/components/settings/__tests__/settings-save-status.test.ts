import { describe, expect, test } from "bun:test";
import { SAVE_STATUS_LABELS, settingsSaveStatus } from "../settings-save-status";

describe("settingsSaveStatus", () => {
  test("an untouched form says there is nothing to save instead of showing a bare grey button", () => {
    expect(settingsSaveStatus({ dirty: false, saving: false, saved: false })).toBe("clean");
    expect(SAVE_STATUS_LABELS.clean).toBe("No changes to save");
  });

  test("an edit shows unsaved changes", () => {
    expect(settingsSaveStatus({ dirty: true, saving: false, saved: false })).toBe("unsaved");
    // A later edit after a save is unsaved again, not still "Saved".
    expect(settingsSaveStatus({ dirty: true, saving: false, saved: true })).toBe("unsaved");
  });

  test("a finished save says so until the next edit", () => {
    expect(settingsSaveStatus({ dirty: false, saving: false, saved: true })).toBe("saved");
    expect(SAVE_STATUS_LABELS.saved).toBe("Saved");
  });

  test("an in-flight save wins over every other state", () => {
    expect(settingsSaveStatus({ dirty: true, saving: true, saved: false })).toBe("saving");
    expect(settingsSaveStatus({ dirty: false, saving: true, saved: true })).toBe("saving");
  });
});
