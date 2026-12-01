/**
 * The phone predicate is written twice — once as a media query in
 * `components/ui/use-mobile.ts` for the shell, once as two Tailwind `@custom-variant`
 * blocks in `index.css` for the stylesheet. A comment is not enough to keep
 * them in step: an edit to one side alone leaves a viewport band where the
 * shell mounts phone chrome the stylesheet hides, which is the exact defect
 * §103 exists to fix. This test is the mechanical binding.
 */

import { describe, expect, test } from "bun:test";
import { MOBILE_VIEWPORT_QUERY } from "@/components/ui/use-mobile";

const CSS = await Bun.file(new URL("../../index.css", import.meta.url)).text();

/** Every `(max-width: 767px)`-shaped feature in a string, as [feature, px]. */
function features(source: string): Array<[string, number]> {
  return [...source.matchAll(/\((max-width|min-width|max-height|min-height):\s*(\d+)px\)/g)].map((m) => [
    m[1] as string,
    Number(m[2]),
  ]);
}

function variantBlock(name: string): string {
  const start = CSS.indexOf(`@custom-variant ${name} {`);
  if (start === -1) throw new Error(`no @custom-variant ${name}`);
  let depth = 0;
  for (let i = start; i < CSS.length; i += 1) {
    if (CSS[i] === "{") depth += 1;
    else if (CSS[i] === "}") {
      depth -= 1;
      if (depth === 0) return CSS.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated @custom-variant ${name}`);
}

describe("the phone predicate is the same question in JS and in CSS", () => {
  test("the `phone` variant repeats the hook's query clause for clause", () => {
    expect(features(variantBlock("phone"))).toEqual(features(MOBILE_VIEWPORT_QUERY));
  });

  test("`not-phone` is the exact complement of `phone`", () => {
    // not(w<=A or (h<=B and w<=C)) === (w>=A+1 and h>=B+1) or w>=C+1
    const phone = features(MOBILE_VIEWPORT_QUERY);
    const [maxWidth, maxHeight, heightMaxWidth] = [phone[0][1], phone[1][1], phone[2][1]];
    expect(features(variantBlock("not-phone"))).toEqual([
      ["min-width", maxWidth + 1],
      ["min-height", maxHeight + 1],
      ["min-width", heightMaxWidth + 1],
    ]);
  });

  test("the two variants classify every viewport exactly once", () => {
    const evaluate = (block: string, width: number, height: number) =>
      block
        .split("@media")
        .slice(1)
        .some((clause) =>
          features(clause.slice(0, clause.indexOf("{"))).every(([feature, limit]) =>
            feature === "max-width"
              ? width <= limit
              : feature === "min-width"
                ? width >= limit
                : feature === "max-height"
                  ? height <= limit
                  : height >= limit,
          ),
        );

    const phone = variantBlock("phone");
    const notPhone = variantBlock("not-phone");
    for (const width of [320, 375, 390, 430, 767, 768, 852, 956, 1024, 1025, 1280, 1440]) {
      for (const height of [390, 402, 440, 500, 501, 620, 800, 900, 1024]) {
        const inPhone = evaluate(phone, width, height);
        expect(evaluate(notPhone, width, height), `${width}x${height}`).toBe(!inPhone);
      }
    }
  });
});
