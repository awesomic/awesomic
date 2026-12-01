import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import {
  composerCardAnchorRect,
  composerSurfaceRect,
  visibleComposerAddButton,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";

/** The box a browser hands back; Bun's test runtime has no layout, so no DOMRect either. */
class Box {
  constructor(
    readonly x = 0,
    readonly y = 0,
    readonly width = 0,
    readonly height = 0,
  ) {}
  get left() {
    return this.x;
  }
  get top() {
    return this.y;
  }
  get right() {
    return this.x + this.width;
  }
  get bottom() {
    return this.y + this.height;
  }
}

const runtime = globalThis as { DOMRect?: unknown };
const ownDOMRect = runtime.DOMRect;
beforeAll(() => {
  runtime.DOMRect = Box;
});
afterAll(() => {
  runtime.DOMRect = ownDOMRect;
});

/** Two phone composers on one page, each rendering its plus button twice (the pill and the open row). */
const { document } = parseHTML(`<body>
  <section id="new-chat" data-mobile-composer-surface>
    <button id="pill-add" data-composer-add-button></button>
    <div><div><button id="row-add" data-composer-add-button></button><button id="capsule"></button></div></div>
  </section>
  <section id="chat" data-mobile-composer-surface>
    <button id="chat-add" data-composer-add-button></button>
  </section>
  <button id="outside"></button>
</body>`);

const byId = (id: string) => document.getElementById(id) as unknown as HTMLElement;

/** Lays an element out at `box`; an element given no box is not rendered (no client rects). */
function place(id: string, box: Box | null): void {
  const el = byId(id);
  el.getBoundingClientRect = () => (box ?? new Box()) as DOMRect;
  el.getClientRects = () => (box ? [box] : []) as unknown as DOMRectList;
}

/** Measured in a real browser: Recents with the composer open, Agent chip shown. */
function layOut(phone: "390x844" | "320x568" | "932x430"): void {
  const surface = {
    "390x844": new Box(12, 664, 366, 100),
    "320x568": new Box(12, 384, 296, 104),
    "932x430": new Box(160, 290, 612, 100),
  };
  const capsule = {
    "390x844": new Box(161, 717, 125, 36),
    "320x568": new Box(69, 437, 99, 29),
    "932x430": new Box(330, 343, 152, 44),
  };
  place("new-chat", surface[phone]);
  place("capsule", capsule[phone]);
  place("pill-add", null);
  place("row-add", new Box(surface[phone].left + 10, capsule[phone].top, capsule[phone].height, capsule[phone].height));
  place("chat", new Box(12, 100, 366, 60));
  place("chat-add", new Box(22, 110, 40, 40));
  place("outside", new Box(200, 40, 44, 44));
}

function expectBox(actual: DOMRect, expected: { left: number; top: number; width: number; height: number }): void {
  expect({ left: actual.left, top: actual.top, width: actual.width, height: actual.height }).toEqual(expected);
}

test("a card opened from the capsule spans its composer edge to edge, level with the capsule's row", () => {
  layOut("390x844");
  expectBox(composerCardAnchorRect(byId("capsule")), { left: 12, top: 717, width: 366, height: 36 });
});

test("on a 320px phone the card still takes the composer's width, not the scaled capsule's", () => {
  layOut("320x568");
  expectBox(composerCardAnchorRect(byId("capsule")), { left: 12, top: 437, width: 296, height: 29 });
});

test("held sideways, the card follows the composer's column instead of the screen", () => {
  layOut("932x430");
  expectBox(composerCardAnchorRect(byId("capsule")), { left: 160, top: 343, width: 612, height: 44 });
});

test("a long prompt growing the composer upward leaves the card at the controls' row", () => {
  layOut("390x844");
  place("new-chat", new Box(12, 300, 366, 464));
  expectBox(composerCardAnchorRect(byId("capsule")), { left: 12, top: 717, width: 366, height: 36 });
});

test("the plus card anchors to the plus button the row shows, never the pill's hidden copy", () => {
  layOut("390x844");
  const add = visibleComposerAddButton(byId("capsule"));
  expect(add).toBe(byId("row-add"));
  expectBox(composerCardAnchorRect(add), { left: 12, top: 717, width: 366, height: 36 });
});

test("each composer's cards take that composer's edges", () => {
  layOut("390x844");
  expect(visibleComposerAddButton(byId("chat-add"))).toBe(byId("chat-add"));
  expectBox(composerCardAnchorRect(byId("chat-add")), { left: 12, top: 110, width: 366, height: 40 });
  expectBox(composerSurfaceRect(byId("chat-add")) as DOMRect, { left: 12, top: 100, width: 366, height: 60 });
});

test("outside a composer a card anchors to its own control, and to nothing before one is mounted", () => {
  layOut("390x844");
  expect(composerSurfaceRect(byId("outside"))).toBeNull();
  expect(composerSurfaceRect(null)).toBeNull();
  expect(visibleComposerAddButton(byId("outside"))).toBeNull();
  expectBox(composerCardAnchorRect(byId("outside")), { left: 200, top: 40, width: 44, height: 44 });
  expectBox(composerCardAnchorRect(null), { left: 0, top: 0, width: 0, height: 0 });
});
