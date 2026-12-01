import { describe, expect, test } from "bun:test";
import {
  consumePromptDocumentSkillSlashTokens,
  createPromptDocument,
  insertPromptDocumentAtoms,
  joinPromptDocumentAtoms,
  normalizePromptDocument,
  type PromptDocumentState,
  removePromptDocumentAtom,
  replacePromptDocumentRange,
  restorePromptDocumentState,
  serializePromptDocument,
  snapshotPromptDocumentState,
  trimPromptDocument,
} from "../prompt-document";

describe("prompt document", () => {
  test("normalizes offsets without changing text or same-offset document order", () => {
    expect(
      normalizePromptDocument({
        text: "A😀B",
        atoms: [
          { id: "end", insertAt: 99 },
          { id: "first", insertAt: 1 },
          { id: "second", insertAt: 1 },
          { id: "split-surrogate", insertAt: 2 },
          { id: "first", insertAt: 4 },
        ],
      }),
    ).toEqual({
      text: "A😀B",
      atoms: [
        { id: "first", insertAt: 1 },
        { id: "second", insertAt: 1 },
        { id: "split-surrogate", insertAt: 1 },
        { id: "end", insertAt: 4 },
      ],
    });
  });

  test("replaces a UTF-16 text selection and remaps surrounding atoms", () => {
    const result = replacePromptDocumentRange(
      createPromptDocument("hello world", [
        { id: "before", insertAt: 2 },
        { id: "inside", insertAt: 7 },
        { id: "after", insertAt: 11 },
      ]),
      { start: 6, end: 11 },
      "team",
    );

    expect(result).toEqual({
      document: {
        text: "hello team",
        atoms: [
          { id: "before", insertAt: 2 },
          { id: "inside", insertAt: 10 },
          { id: "after", insertAt: 10 },
        ],
      },
      caret: { insertAt: 10 },
    });
  });

  test("never slices through an emoji when a stale selection splits its surrogate pair", () => {
    const document = createPromptDocument("A😀B", [{ id: "after-emoji", insertAt: 3 }]);

    expect(replacePromptDocumentRange(document, { start: 2, end: 2 }, "!")).toEqual({
      document: {
        text: "A😀!B",
        atoms: [{ id: "after-emoji", insertAt: 4 }],
      },
      caret: { insertAt: 4 },
    });
    expect(replacePromptDocumentRange(document, { start: 1, end: 2 }, "X").document.text).toBe("AXB");
  });

  test("inserts stable atom IDs at a replaced selection and preserves same-offset order", () => {
    const result = insertPromptDocumentAtoms(
      createPromptDocument("before selected after", [
        { id: "existing-a", insertAt: 7 },
        { id: "existing-b", insertAt: 7 },
      ]),
      { start: 7, end: 15 },
      ["new-a", "new-b"],
    );

    expect(result).toEqual({
      document: {
        text: "before  after",
        atoms: [
          { id: "existing-a", insertAt: 7 },
          { id: "existing-b", insertAt: 7 },
          { id: "new-a", insertAt: 7 },
          { id: "new-b", insertAt: 7 },
        ],
      },
      caret: { insertAt: 7, afterAtomId: "new-b" },
    });
  });

  test("distinguishes a collapsed caret before, between, and after same-offset atoms", () => {
    const document = createPromptDocument("AB", [
      { id: "first", insertAt: 1 },
      { id: "second", insertAt: 1 },
    ]);

    expect(replacePromptDocumentRange(document, { start: 1, end: 1, afterAtomId: "first" }, "X").document).toEqual({
      text: "AXB",
      atoms: [
        { id: "first", insertAt: 1 },
        { id: "second", insertAt: 2 },
      ],
    });
    expect(insertPromptDocumentAtoms(document, { start: 1, end: 1 }, ["before"]).document.atoms).toEqual([
      { id: "before", insertAt: 1 },
      { id: "first", insertAt: 1 },
      { id: "second", insertAt: 1 },
    ]);
    expect(
      insertPromptDocumentAtoms(document, { start: 1, end: 1, afterAtomId: "first" }, ["between"]).document.atoms,
    ).toEqual([
      { id: "first", insertAt: 1 },
      { id: "between", insertAt: 1 },
      { id: "second", insertAt: 1 },
    ]);
  });

  test("joins ID-keyed registries in document order and fails closed for either missing join", () => {
    const document = createPromptDocument("abc", [
      { id: "second", insertAt: 2 },
      { id: "first", insertAt: 0 },
    ]);
    const payloadById = { first: { name: "first.txt" }, second: { name: "second.txt" } };
    const uploadById = { first: "ready", second: "uploading" } as const;

    expect(joinPromptDocumentAtoms(document, payloadById, uploadById)).toEqual({
      ok: true,
      atoms: [
        {
          id: "first",
          insertAt: 0,
          payload: { name: "first.txt" },
          upload: "ready",
        },
        {
          id: "second",
          insertAt: 2,
          payload: { name: "second.txt" },
          upload: "uploading",
        },
      ],
    });
    expect(joinPromptDocumentAtoms(document, { first: payloadById.first }, { second: "ready" })).toEqual({
      ok: false,
      missingPayloadIds: ["second"],
      missingUploadIds: ["first"],
    });
  });

  test("removes document and registry state together and restores an immutable rollback snapshot", () => {
    const original: PromptDocumentState<{ name: string }, { status: string }> = {
      document: createPromptDocument("draft", [
        { id: "a", insertAt: 0 },
        { id: "b", insertAt: 5 },
      ]),
      payloadById: { b: { name: "b.txt" }, a: { name: "a.txt" } },
      uploadById: { b: { status: "ready" }, a: { status: "error" } },
    };
    const snapshot = snapshotPromptDocumentState(original);
    const removed = removePromptDocumentAtom(original, "a");

    expect(removed).toEqual({
      document: { text: "draft", atoms: [{ id: "b", insertAt: 5 }] },
      payloadById: { b: { name: "b.txt" } },
      uploadById: { b: { status: "ready" } },
    });
    expect(restorePromptDocumentState(snapshot)).toEqual(original);
    expect(restorePromptDocumentState(snapshot)).not.toBe(original);
  });

  test("remaps placements through trim and slash-token consumption", () => {
    const trimmed = trimPromptDocument(
      createPromptDocument("  build this  ", [
        { id: "leading", insertAt: 1 },
        { id: "middle", insertAt: 8 },
        { id: "trailing", insertAt: 14 },
      ]),
    );
    expect(trimmed).toEqual({
      text: "build this",
      atoms: [
        { id: "leading", insertAt: 0 },
        { id: "middle", insertAt: 6 },
        { id: "trailing", insertAt: 10 },
      ],
    });

    expect(
      consumePromptDocumentSkillSlashTokens(
        createPromptDocument("Build /seo now", [
          { id: "before-token", insertAt: 6 },
          { id: "inside-token", insertAt: 8 },
          { id: "after-token", insertAt: 11 },
        ]),
        ["seo"],
      ),
    ).toEqual({
      document: {
        text: "Build now",
        atoms: [
          { id: "before-token", insertAt: 6 },
          { id: "inside-token", insertAt: 6 },
          { id: "after-token", insertAt: 6 },
        ],
      },
      slugs: ["seo"],
      placements: [{ slug: "seo", insertAt: 6 }],
    });
  });

  test("serializes only the plain typed model and never editor markup", () => {
    const serialized = serializePromptDocument(
      createPromptDocument("<b>literal text</b>", [{ id: "file-id", insertAt: 3 }]),
    );

    expect(serialized).toEqual({
      text: "<b>literal text</b>",
      atoms: [{ id: "file-id", insertAt: 3 }],
    });
    expect(Object.keys(serialized)).toEqual(["text", "atoms"]);
    expect(JSON.stringify(serialized)).not.toContain("innerHTML");
    expect(JSON.stringify(serialized)).not.toContain("contentEditable");
  });
});
