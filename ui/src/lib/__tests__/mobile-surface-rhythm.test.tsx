/**
 * The two rows of mobile chrome share one rhythm, and that rhythm is a property
 * of the row rather than of how many buttons a page happens to have. Stretching
 * the view buttons to fill the width made the step depend on the count and
 * broke the 44px floor as soon as a page grew one more control, so the shape is
 * pinned here: same fixed square for every button, same side padding for both
 * rows, no button carrying emphasis of its own.
 */

import { describe, expect, test } from "bun:test";
import { LayoutList, Plus, Settings } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { type MobileNavRowItem, MobileSurfaceNavRow } from "@/components/shell/nav-mobile/MobileSurfaceNavRow";

const HEADER_SOURCE = await Bun.file(
  new URL("../../components/shell/nav-mobile/MobileSurfaceHeader.tsx", import.meta.url),
).text();

function item(key: string, label: string, icon: MobileNavRowItem["icon"]): MobileNavRowItem {
  return { key, label, icon, onSelect: () => {} };
}

function rowMarkup(views: MobileNavRowItem[], exits: MobileNavRowItem[]): string {
  return renderToStaticMarkup(<MobileSurfaceNavRow ariaLabel="Project views" views={views} exits={exits} />);
}

function buttonClasses(views: MobileNavRowItem[], exits: MobileNavRowItem[]): string[] {
  const html = rowMarkup(views, exits);
  return [...html.matchAll(/<button[^>]*class="([^"]*)"/g)].map((match) => match[1] ?? "");
}

const FIVE_VIEWS = [
  item("preview", "Preview", LayoutList),
  item("video", "Video", LayoutList),
  item("settings", "Settings", Settings),
  item("skills", "Skills", LayoutList),
  item("files", "Files", LayoutList),
];
const TWO_EXITS = [item("chats", "All chats", LayoutList), item("new", "New chat", Plus)];

describe("the mobile nav row keeps one rhythm", () => {
  test("every control is the same fixed square, views and ways out alike", () => {
    const classes = buttonClasses(FIVE_VIEWS, TWO_EXITS);

    expect(classes).toHaveLength(7);
    for (const className of classes) {
      expect(className).toContain("size-11");
      expect(className).toContain("shrink-0");
      expect(className).not.toContain("flex-1");
    }
  });

  test("the rhythm does not change when the number of buttons does", () => {
    const seven = new Set(buttonClasses(FIVE_VIEWS, TWO_EXITS));
    const four = new Set(buttonClasses(FIVE_VIEWS.slice(0, 3), TWO_EXITS.slice(0, 1)));

    // One class string across the whole row, and the same one at either length.
    expect(seven.size).toBe(1);
    expect(four).toEqual(seven);
  });

  test("no button carries emphasis of its own", () => {
    for (const className of buttonClasses(FIVE_VIEWS, TWO_EXITS)) {
      expect(className).not.toContain("bg-foreground");
      expect(className).not.toContain("text-background");
    }
    // The removed `filled` flag is gone from the type, so a caller that tries
    // to set it no longer compiles — that is the real guard, not a text match.
  });

  test("both rows carry the same side padding and the same gap, so their icons line up", () => {
    expect(rowMarkup(FIVE_VIEWS, TWO_EXITS)).toContain("px-1 py-1");
    expect(rowMarkup(FIVE_VIEWS, TWO_EXITS)).toContain("gap-1 ");
    expect(HEADER_SOURCE).toContain("px-1 py-2");
    expect(HEADER_SOURCE).not.toContain("pr-2.5");
    // 44px boxes and a 4px gap in both rows put every trailing icon of one row
    // over the matching icon of the other.
    expect(HEADER_SOURCE).toContain("items-center gap-1");
  });

  test("the header's controls sit at the same 44px as the row below", () => {
    expect(HEADER_SOURCE).toContain("[&_button]:size-11!");
    expect(HEADER_SOURCE).not.toContain("[&_button]:size-9!");
  });
});
