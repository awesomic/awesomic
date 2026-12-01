import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { type EditModeKeyInput, editModeKeyAction, isTextFieldTarget } from "../use-edit-mode-keys";

const base: EditModeKeyInput = {
  key: "z",
  metaKey: true,
  ctrlKey: false,
  shiftKey: false,
  defaultPrevented: false,
  inTextField: false,
  inLayer: false,
  hasSelection: true,
};

describe("editModeKeyAction", () => {
  it("maps Cmd/Ctrl+Z, Shift+Cmd/Ctrl+Z and Cmd/Ctrl+Y to undo and redo", () => {
    expect(editModeKeyAction(base)).toBe("undo");
    expect(editModeKeyAction({ ...base, shiftKey: true })).toBe("redo");
    expect(editModeKeyAction({ ...base, metaKey: false, ctrlKey: true, key: "y" })).toBe("redo");
    expect(editModeKeyAction({ ...base, metaKey: false })).toBeNull();
  });

  it("leaves undo to the text field the user is typing in", () => {
    expect(editModeKeyAction({ ...base, inTextField: true })).toBeNull();
    expect(editModeKeyAction({ ...base, inTextField: true, shiftKey: true })).toBeNull();
  });

  it("lets Escape close a popover first, then leave a field, then clear the selection", () => {
    const esc = { ...base, key: "Escape", metaKey: false };
    expect(editModeKeyAction({ ...esc, inLayer: true, inTextField: true })).toBeNull();
    expect(editModeKeyAction({ ...esc, inTextField: true })).toBe("blur-field");
    expect(editModeKeyAction(esc)).toBe("deselect");
    expect(editModeKeyAction({ ...esc, hasSelection: false })).toBeNull();
  });

  it("ignores keys another handler already consumed", () => {
    expect(editModeKeyAction({ ...base, defaultPrevented: true })).toBeNull();
    expect(editModeKeyAction({ ...base, key: "Escape", metaKey: false, defaultPrevented: true })).toBeNull();
  });
});

describe("isTextFieldTarget", () => {
  const { document } = parseHTML(
    `<html><body>
      <input id="plain"><input id="text" type="text"><input id="number" type="number">
      <input id="angle" type="range"><input id="pick" type="color"><input id="check" type="checkbox">
      <input id="upload" type="file"><textarea id="area"></textarea>
      <div contenteditable="true"><span id="inside"></span></div><button id="button"></button>
    </body></html>`,
  );
  const field = (id: string) => document.getElementById(id) as unknown as Element;

  it("counts inputs that take typed text, textareas and editable content", () => {
    for (const id of ["plain", "text", "number", "area", "inside"]) expect(isTextFieldTarget(field(id))).toBe(true);
  });

  it("leaves Cmd/Ctrl+Z to edit mode after dragging the angle slider or using another non-text control", () => {
    for (const id of ["angle", "pick", "check", "upload", "button"]) expect(isTextFieldTarget(field(id))).toBe(false);
    expect(isTextFieldTarget(null)).toBe(false);
    expect(editModeKeyAction({ ...base, inTextField: isTextFieldTarget(field("angle")) })).toBe("undo");
  });
});
