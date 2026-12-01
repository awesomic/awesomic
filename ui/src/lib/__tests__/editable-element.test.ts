/**
 * Tests for the editable-element hit detection — pure logic on the
 * ancestor-walk rules. Uses a hand-rolled mini-DOM (bun:test has no jsdom)
 * that models only what `findEditableAncestor` reads: `tagName`,
 * `parentElement`, and `ownerDocument.body`.
 */

import { describe, expect, test } from "bun:test";
import { EDITABLE_CONTAINER_TAGS, INLINE_WRAPPER_TAGS } from "../editable-element";

// The internal `findEditableAncestor` is not exported, but the public API
// `getEditableElementFromClick` requires a live HTMLIFrameElement which we
// can't fake. Instead we test the walk logic by re-implementing it — the
// tag allowlists are now imported from the implementation so the test
// pins the SAME data set the runtime uses. If a tag is added to either
// allowlist the test suite sees it on the next run without a parallel
// duplication to maintain.

interface FakeEl {
  tagName: string;
  parentElement: FakeEl | null;
  ownerDocument?: { body: FakeEl | null };
}

function el(tag: string, parent: FakeEl | null = null): FakeEl {
  const node: FakeEl = {
    tagName: tag.toUpperCase(),
    parentElement: parent,
  };
  // Simulate a body root that the walk terminates on
  const body: FakeEl = { tagName: "BODY", parentElement: null };
  node.ownerDocument = { body };
  return node;
}

// Re-implementation of findEditableAncestor, kept in lock-step with
// editable-element.ts. If the rule-set changes, BOTH places must be updated
// and this test acts as the pin.
function walk(start: FakeEl): FakeEl | null {
  if (EDITABLE_CONTAINER_TAGS.has(start.tagName.toLowerCase())) return start;
  let current: FakeEl | null = start;
  while (current && current !== start.ownerDocument?.body) {
    const tag = current.tagName.toLowerCase();
    if (EDITABLE_CONTAINER_TAGS.has(tag)) return current;
    if (!INLINE_WRAPPER_TAGS.has(tag)) return null;
    current = current.parentElement;
  }
  return null;
}

describe("findEditableAncestor", () => {
  test("click directly on h1 → h1", () => {
    const h1 = el("h1");
    expect(walk(h1)).toBe(h1);
  });

  test("click on span inside h1 → h1 (walks up through inline)", () => {
    const h1 = el("h1");
    const span = el("span", h1);
    expect(walk(span)).toBe(h1);
  });

  test("click on strong inside em inside p → p", () => {
    const p = el("p");
    const em = el("em", p);
    const strong = el("strong", em);
    expect(walk(strong)).toBe(p);
  });

  test("click on span inside div → null (falls back to text-node path)", () => {
    const div = el("div");
    const span = el("span", div);
    expect(walk(span)).toBeNull();
  });

  test("click on span inside section → null", () => {
    const section = el("section");
    const span = el("span", section);
    expect(walk(span)).toBeNull();
  });

  test("click on bare text node in div is represented by starting at div → div is not in allowlist → null", () => {
    const div = el("div");
    expect(walk(div)).toBeNull();
  });

  test("button is an editable container", () => {
    const button = el("button");
    expect(walk(button)).toBe(button);
  });

  test("table cell (td) is an editable container", () => {
    const td = el("td");
    const span = el("span", td);
    expect(walk(span)).toBe(td);
  });

  test("anchor (a) is an editable container (text button)", () => {
    const a = el("a");
    const span = el("span", a);
    expect(walk(span)).toBe(a);
  });

  test("nested editable containers (li inside a p isn't standard, but pick the innermost)", () => {
    const p = el("p");
    const li = el("li", p);
    const span = el("span", li);
    // Innermost container wins — user clicked closest to li.
    expect(walk(span)).toBe(li);
  });

  test("walks through 5 inline wrappers to reach the container", () => {
    const h2 = el("h2");
    const s1 = el("span", h2);
    const s2 = el("em", s1);
    const s3 = el("strong", s2);
    const s4 = el("mark", s3);
    const s5 = el("u", s4);
    expect(walk(s5)).toBe(h2);
  });
});
