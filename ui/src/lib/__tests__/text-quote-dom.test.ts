import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { rangeToTextOffsets, textOffsetsToBoundaries } from "../text-quote-dom";

function article(html: string): HTMLElement {
  const { document } = parseHTML(`<html><body><article>${html}</article><p>outside</p></body></html>`);
  const root = document.querySelector("article");
  if (!root) throw new Error("no article");
  return root as unknown as HTMLElement;
}

describe("text quote DOM offsets", () => {
  const root = article("<h2>Plan</h2>\n<p>Ship <strong>on Friday</strong> unless QA.</p><!-- note --><p>Done</p>");
  const text = root.textContent ?? "";

  test("text-node boundaries map to offsets in textContent", () => {
    const strong = root.querySelector("strong")?.firstChild as Node;
    const after = root.querySelectorAll("p")[0]?.lastChild as Node;
    const offsets = rangeToTextOffsets(root, {
      startContainer: strong,
      startOffset: 3,
      endContainer: after,
      endOffset: 7,
    });
    expect(offsets).not.toBeNull();
    expect(text.slice(offsets?.start, offsets?.end)).toBe("Friday unless");
  });

  test("element boundaries count the text before the child they point at", () => {
    const paragraph = root.querySelectorAll("p")[0] as unknown as Node;
    // Whole paragraph, as a triple click selects it: (p, 0) .. (p, childCount).
    const offsets = rangeToTextOffsets(root, {
      startContainer: paragraph,
      startOffset: 0,
      endContainer: paragraph,
      endOffset: paragraph.childNodes.length,
    });
    expect(text.slice(offsets?.start, offsets?.end)).toBe("Ship on Friday unless QA.");
  });

  test("a selection that runs past the document stops at its edges; one that misses it gives nothing", () => {
    const outside = Array.from(root.ownerDocument.querySelectorAll("p")).filter((p) => !root.contains(p));
    const after = outside[outside.length - 1]?.firstChild as Node;
    const strong = root.querySelector("strong")?.firstChild as Node;
    const toBelow = rangeToTextOffsets(root, {
      startContainer: strong,
      startOffset: 3,
      endContainer: after,
      endOffset: 2,
    });
    expect(text.slice(toBelow?.start, toBelow?.end)).toBe(text.slice(text.indexOf("Friday")));
    const body = root.ownerDocument.body as unknown as Node;
    const fromAbove = rangeToTextOffsets(root, {
      startContainer: body,
      startOffset: 0,
      endContainer: strong,
      endOffset: 2,
    });
    expect(text.slice(fromAbove?.start, fromAbove?.end)).toBe(text.slice(0, text.indexOf("on Friday") + 2));
    expect(rangeToTextOffsets(root, { startContainer: after, startOffset: 0, endContainer: after, endOffset: 2 })).toBe(
      null,
    );
  });

  test("offsets map back to boundaries that read the same passage", () => {
    const start = text.indexOf("on Friday unless");
    const end = start + "on Friday unless".length;
    const boundaries = textOffsetsToBoundaries(root, start, end);
    expect(boundaries?.startContainer).toBe(root.querySelector("strong")?.firstChild as Node);
    expect(boundaries?.startOffset).toBe(0);
    expect((boundaries?.endContainer as CharacterData).data).toBe(" unless QA.");
    expect(boundaries?.endOffset).toBe(" unless".length);
    expect(rangeToTextOffsets(root, boundaries as NonNullable<typeof boundaries>)).toEqual({ start, end });
  });

  test("a start on a node edge opens the next node; offsets past the text give nothing", () => {
    const start = text.indexOf("Done");
    const boundaries = textOffsetsToBoundaries(root, start, start + 4);
    expect((boundaries?.startContainer as CharacterData).data).toBe("Done");
    expect(textOffsetsToBoundaries(root, 0, text.length + 1)).toBeNull();
    expect(textOffsetsToBoundaries(root, 5, 2)).toBeNull();
  });
});
