import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import {
  focusMovedToAnotherCard,
  movesListHighlight,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";

const { document } = parseHTML(`<body>
  <section data-mobile-composer-surface><div id="editor" contenteditable></div></section>
  <div data-radix-popper-content-wrapper><div role="dialog"><button id="attach">Attach file</button></div></div>
</body>`);

test("a card that closes while another card holds focus leaves focus there", () => {
  expect(focusMovedToAnotherCard(document.getElementById("attach"))).toBe(true);
});

test("a card that closes with focus on the page or the editor hands focus back to the editor", () => {
  expect(focusMovedToAnotherCard(document.body)).toBe(false);
  expect(focusMovedToAnotherCard(document.getElementById("editor"))).toBe(false);
  expect(focusMovedToAnotherCard(null)).toBe(false);
});

test("every key that moves a card list's highlight reveals it", () => {
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    expect(movesListHighlight({ key, ctrlKey: false })).toBe(true);
  }
  for (const key of ["n", "j", "p", "k", "N"]) {
    expect(movesListHighlight({ key, ctrlKey: true })).toBe(true);
  }
});

test("typing in the search keeps the highlight hidden", () => {
  for (const key of ["a", "n", "Enter", "Backspace", " "]) {
    expect(movesListHighlight({ key, ctrlKey: false })).toBe(false);
  }
  expect(movesListHighlight({ key: "a", ctrlKey: true })).toBe(false);
});
