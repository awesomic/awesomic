import { describe, expect, test } from "bun:test";
import { MOBILE_VIEWPORT_QUERY, TABLET_COMPACT_VIEWPORT_QUERY } from "../use-mobile";

type Screen = { width: number; height: number; coarse: boolean };

/** Evaluates the subset of media features the two predicates use. */
function matches(query: string, screen: Screen): boolean {
  return query.split(",").some((clause) =>
    clause.split(" and ").every((feature) => {
      const f = feature.trim();
      if (f === "(pointer: coarse)") return screen.coarse;
      const m = f.match(/^\((min|max)-(width|height):\s*(\d+)px\)$/);
      if (!m) throw new Error(`unsupported feature ${f}`);
      const value = m[2] === "width" ? screen.width : screen.height;
      return m[1] === "min" ? value >= Number(m[3]) : value <= Number(m[3]);
    }),
  );
}

const ipad = (width: number, height: number): Screen => ({ width, height, coarse: true });

describe("tablet-compact viewport", () => {
  test("an upright iPad or a Split View pane slides the sidebar over", () => {
    for (const s of [ipad(768, 1024), ipad(820, 1180), ipad(834, 1194), ipad(1024, 1366), ipad(981, 820)]) {
      expect(matches(TABLET_COMPACT_VIEWPORT_QUERY, s)).toBe(true);
      expect(matches(MOBILE_VIEWPORT_QUERY, s)).toBe(false);
    }
  });

  test("an iPad held sideways keeps the sidebar docked", () => {
    for (const s of [ipad(1133, 744), ipad(1180, 820), ipad(1194, 834), ipad(1366, 1024)]) {
      expect(matches(TABLET_COMPACT_VIEWPORT_QUERY, s)).toBe(false);
    }
  });

  test("phones and narrow desktop windows are never the tablet band", () => {
    for (const s of [ipad(390, 844), ipad(744, 1133), ipad(932, 430), ipad(678, 1024)]) {
      expect(matches(TABLET_COMPACT_VIEWPORT_QUERY, s)).toBe(false);
    }
    expect(matches(TABLET_COMPACT_VIEWPORT_QUERY, { width: 900, height: 900, coarse: false })).toBe(false);
  });
});
