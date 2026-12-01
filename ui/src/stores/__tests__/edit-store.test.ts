import { beforeEach, describe, expect, it } from "bun:test";
import type { ImageEdit, StyleEdit, TextEdit } from "@/lib/preview-edit-patch";
import { type EditSelection, useEditStore } from "../edit-store";

function store() {
  return useEditStore.getState();
}

function reset() {
  useEditStore.setState({
    editModeTaskId: null,
    editedPath: null,
    selection: null,
    edits: [],
    textEdits: [],
    imageEdits: [],
    textOriginals: {},
    imageOriginals: {},
    imageLive: {},
    past: [],
    future: [],
    persistWriteSeq: 0,
  });
}

function edit(property: string, value: string, selector = "h1:nth-of-type(1)"): StyleEdit {
  return { selector, property, value, viewport: "desktop" };
}

function textEdit(value: string, originalText = "Hello", selector = "h1:nth-of-type(1)"): TextEdit {
  return { selector, value, originalText };
}

function imageEdit(value: string, selector = "img:nth-of-type(1)"): ImageEdit {
  return { selector, value };
}

const SELECTION: EditSelection = {
  selector: "h1:nth-of-type(1)",
  tag: "h1",
  text: "Hello",
  computed: { color: "rgb(0, 0, 0)", fontSize: "48px" },
  inlineCss: "",
  editableText: "Hello",
  imageSrc: null,
};

describe("edit-store", () => {
  beforeEach(reset);

  describe("setEditMode", () => {
    it("enters edit-mode keyed by task + path", () => {
      store().setEditMode(true, "task-1", "index.html");
      expect(store().editModeTaskId).toBe("task-1");
      expect(store().editedPath).toBe("index.html");
    });

    it("clears the session on exit", () => {
      store().setEditMode(true, "task-1", "index.html");
      store().selectElement(SELECTION);
      store().setEdit(edit("color", "red"));
      store().setEditMode(false);
      expect(store().editModeTaskId).toBeNull();
      expect(store().editedPath).toBeNull();
      expect(store().selection).toBeNull();
      expect(store().edits).toEqual([]);
      expect(store().past).toEqual([]);
      expect(store().future).toEqual([]);
    });

    it("re-entering resets a stale selection + edits", () => {
      store().setEditMode(true, "task-1", "index.html");
      store().selectElement(SELECTION);
      store().setEdit(edit("color", "red"));
      store().setEditMode(true, "task-2", "other.html");
      expect(store().selection).toBeNull();
      expect(store().edits).toEqual([]);
    });
  });

  describe("selectElement", () => {
    it("stores then clears the selection", () => {
      store().selectElement(SELECTION);
      expect(store().selection).toEqual(SELECTION);
      store().selectElement(null);
      expect(store().selection).toBeNull();
    });

    it("keeps the page's original text when an edited element is read again", () => {
      // The page reports the live (already edited) text when the element is
      // re-read after a screen-size switch or a re-click.
      store().setTextEdit(textEdit("Spring sale"));
      store().selectElement({ ...SELECTION, text: "Spring sale", editableText: "Spring sale" });
      expect(store().selection?.editableText).toBe("Hello");
      expect(store().selection?.text).toBe("Spring sale");
    });

    it("anchors a second text edit to the page's original text", () => {
      store().selectElement(SELECTION);
      store().setTextEdit(textEdit("Spring sale"));
      store().selectElement({ ...SELECTION, editableText: "Spring sale" });
      const original = store().selection?.editableText ?? "";
      store().setTextEdit(textEdit("Summer sale", original));
      expect(store().textEdits).toEqual([textEdit("Summer sale", "Hello")]);
    });

    it("uses the reported text for an element with no text edit yet", () => {
      store().setTextEdit(textEdit("Spring sale"));
      const other = { ...SELECTION, selector: "p:nth-of-type(1)", editableText: "Second line" };
      store().selectElement(other);
      expect(store().selection).toEqual(other);
    });
  });

  describe("setEdit", () => {
    it("appends a new edit", () => {
      store().setEdit(edit("color", "red"));
      expect(store().edits).toEqual([edit("color", "red")]);
    });

    it("upserts the same (viewport, selector, property) slot in place", () => {
      store().setEdit(edit("color", "red"));
      store().setEdit(edit("color", "blue"));
      expect(store().edits).toEqual([edit("color", "blue")]);
    });

    it("keeps distinct properties + distinct viewports separate", () => {
      store().setEdit(edit("color", "red"));
      store().setEdit(edit("fontSize", "60px"));
      store().setEdit({ ...edit("color", "green"), viewport: "mobile" });
      expect(store().edits).toHaveLength(3);
    });

    it("clears the redo stack on a fresh edit", () => {
      store().setEdit(edit("color", "red"));
      store().undo();
      expect(store().future).toHaveLength(1);
      store().setEdit(edit("fontSize", "60px"));
      expect(store().future).toEqual([]);
    });
  });

  describe("setEdits (batch)", () => {
    it("upserts several edits in a single undo step", () => {
      store().setEdits([edit("backgroundImage", "linear-gradient(...)"), edit("color", "transparent")]);
      expect(store().edits).toHaveLength(2);
      expect(store().past).toHaveLength(1);
      store().undo();
      expect(store().edits).toEqual([]);
    });

    it("replaces matching slots in place", () => {
      store().setEdit(edit("color", "red"));
      store().setEdits([edit("color", "transparent"), edit("backgroundImage", "linear-gradient(...)")]);
      expect(store().edits).toHaveLength(2);
      expect(store().edits.find((e) => e.property === "color")?.value).toBe("transparent");
    });
  });

  describe("setTextEdit", () => {
    it("appends a text edit and records the original once", () => {
      store().setTextEdit(textEdit("Hi there"));
      expect(store().textEdits).toEqual([textEdit("Hi there")]);
      expect(store().textOriginals).toEqual({ "h1:nth-of-type(1)": "Hello" });
    });

    it("upserts the same selector and keeps the first-captured original", () => {
      store().setTextEdit(textEdit("First"));
      store().setTextEdit({ selector: "h1:nth-of-type(1)", value: "Second", originalText: "DRIFTED" });
      expect(store().textEdits).toHaveLength(1);
      expect(store().textEdits[0]?.value).toBe("Second");
      expect(store().textOriginals["h1:nth-of-type(1)"]).toBe("Hello");
    });
  });

  describe("setImageEdit", () => {
    it("refuses an image swap from a session that has ended, so it never lands on the next page", () => {
      store().setEditMode(true, "task-1", "a.html", "owner-1");
      const startedOnA = store().editSession;
      // The upload is still running when the user moves to page B.
      store().setEditMode(true, "task-1", "b.html", "owner-1");
      expect(store().setImageEdit(imageEdit("new.png"), "old.png", "data:live", startedOnA)).toBe(false);
      expect(store().imageEdits).toEqual([]);
      expect(store().imageLive).toEqual({});
      expect(store().past).toEqual([]);
      expect(store().setImageEdit(imageEdit("new.png"), "old.png", "data:live", store().editSession)).toBe(true);
      expect(store().imageEdits).toEqual([imageEdit("new.png")]);
    });

    it("appends an image edit and records the original + live src", () => {
      store().setImageEdit(imageEdit("new.png"), "old.png", "data:live", store().editSession);
      expect(store().imageEdits).toEqual([imageEdit("new.png")]);
      expect(store().imageOriginals).toEqual({ "img:nth-of-type(1)": "old.png" });
      expect(store().imageLive).toEqual({ "img:nth-of-type(1)": "data:live" });
    });

    it("upserts the same selector, keeps first original, updates live", () => {
      store().setImageEdit(imageEdit("one.png"), "old.png", "data:one", store().editSession);
      store().setImageEdit(imageEdit("two.png"), "DRIFTED.png", "data:two", store().editSession);
      expect(store().imageEdits).toHaveLength(1);
      expect(store().imageEdits[0]?.value).toBe("two.png");
      expect(store().imageOriginals["img:nth-of-type(1)"]).toBe("old.png");
      expect(store().imageLive["img:nth-of-type(1)"]).toBe("data:two");
    });

    it("undo drops the image edit but keeps the original for live-restore", () => {
      store().setImageEdit(imageEdit("new.png"), "old.png", "data:live", store().editSession);
      store().undo();
      expect(store().imageEdits).toEqual([]);
      expect(store().imageOriginals["img:nth-of-type(1)"]).toBe("old.png");
      store().redo();
      expect(store().imageEdits).toEqual([imageEdit("new.png")]);
    });
  });

  describe("undo / redo across styles + text", () => {
    it("undo restores the previous text snapshot but keeps the original", () => {
      store().setTextEdit(textEdit("Changed"));
      store().undo();
      expect(store().textEdits).toEqual([]);
      // Original survives undo so live-apply can restore it.
      expect(store().textOriginals["h1:nth-of-type(1)"]).toBe("Hello");
      store().redo();
      expect(store().textEdits).toEqual([textEdit("Changed")]);
    });

    it("a style edit then a text edit undo independently", () => {
      store().setEdit(edit("color", "red"));
      store().setTextEdit(textEdit("New"));
      store().undo();
      expect(store().textEdits).toEqual([]);
      expect(store().edits).toEqual([edit("color", "red")]);
      store().undo();
      expect(store().edits).toEqual([]);
    });
  });

  describe("markPersisted", () => {
    it("increments persistWriteSeq on each call", () => {
      expect(store().persistWriteSeq).toBe(0);
      store().markPersisted();
      store().markPersisted();
      expect(store().persistWriteSeq).toBe(2);
    });

    it("survives edit-mode enter/exit (monotonic across sessions)", () => {
      store().markPersisted();
      store().setEditMode(true, "task-1", "index.html");
      expect(store().persistWriteSeq).toBe(1);
      store().markPersisted();
      store().setEditMode(false);
      expect(store().persistWriteSeq).toBe(2);
    });
  });

  describe("undo / redo", () => {
    it("undo restores the previous snapshot", () => {
      store().setEdit(edit("color", "red"));
      store().setEdit(edit("color", "blue"));
      store().undo();
      expect(store().edits).toEqual([edit("color", "red")]);
      store().undo();
      expect(store().edits).toEqual([]);
    });

    it("redo re-applies an undone snapshot", () => {
      store().setEdit(edit("color", "red"));
      store().undo();
      expect(store().edits).toEqual([]);
      store().redo();
      expect(store().edits).toEqual([edit("color", "red")]);
    });

    it("undo on empty history is a no-op", () => {
      store().undo();
      expect(store().edits).toEqual([]);
      expect(store().past).toEqual([]);
    });

    it("redo with nothing to redo is a no-op", () => {
      store().setEdit(edit("color", "red"));
      store().redo();
      expect(store().edits).toEqual([edit("color", "red")]);
    });
  });
});
