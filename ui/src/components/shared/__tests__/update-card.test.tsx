import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { UpdateCard } from "../update-card";

describe("UpdateCard", () => {
  test("draws preview, note, answer row, then footer, in that order", () => {
    const html = renderToString(
      <UpdateCard
        label="Update"
        preview={<i>PREVIEW</i>}
        note={<p>NOTE</p>}
        feedback={<b>FEEDBACK</b>}
        actions={<u>ACTIONS</u>}
        footer={<s>FOOTER</s>}
      />,
    );
    const order = ["PREVIEW", "NOTE", "FEEDBACK", "ACTIONS", "FOOTER"].map((text) => html.indexOf(text));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('aria-label="Update"');
  });

  test("an absent slot leaves no empty row", () => {
    const html = renderToString(<UpdateCard label="Update" note={<p>NOTE</p>} />);
    expect(html).not.toContain("flex-wrap");
  });

  test("the actions sit at the right edge only when the card has some", () => {
    expect(renderToString(<UpdateCard label="Update" feedback={<b>F</b>} />)).not.toContain("ml-auto");
    expect(renderToString(<UpdateCard label="Update" actions={<b>A</b>} />)).toContain("ml-auto");
  });
});
