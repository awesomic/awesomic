import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { badgeVariants } from "../badge";

// The Mira badge keeps its utilities in `mira.css` and emits `cn-badge-*` markers, so
// asserting utility strings here would only re-describe the stylesheet. What the cva
// owns is the mapping variant -> marker; `mira.css` owning a rule for that marker is
// the other half, and a variant that satisfies one but not the other renders unstyled.
const miraCss = readFileSync(resolve(import.meta.dir, "../../../styles/mira.css"), "utf8");
const maiaCss = readFileSync(resolve(import.meta.dir, "../../../styles/maia.css"), "utf8");

const VARIANTS = [
  "default",
  "secondary",
  "destructive",
  "outline",
  "ghost",
  "link",
  "success",
  "neutral",
  "warning",
  "info",
] as const;

const SIZES = ["default", "sm"] as const;

describe("badgeVariants", () => {
  it("emits the base marker plus the defaults", () => {
    const cls = badgeVariants({});
    expect(cls).toContain("cn-badge");
    expect(cls).toContain("cn-badge-variant-default");
    expect(cls).toContain("cn-badge-size-default");
  });

  it("emits a marker for every variant, and mira.css and maia.css style it", () => {
    for (const variant of VARIANTS) {
      expect(badgeVariants({ variant })).toContain(`cn-badge-variant-${variant}`);
      expect(miraCss).toContain(`.cn-badge-variant-${variant}:not(:where(.style-maia *)) {`);
      expect(maiaCss).toContain(`.cn-badge-variant-${variant} {`);
    }
  });

  it("emits a marker for every size, and mira.css and maia.css style it", () => {
    for (const size of SIZES) {
      expect(badgeVariants({ size })).toContain(`cn-badge-size-${size}`);
      expect(miraCss).toContain(`.cn-badge-size-${size}:not(:where(.style-maia *)) {`);
      expect(maiaCss).toContain(`.cn-badge-size-${size} {`);
    }
  });

  // Status chips are the reason the set is wider than stock shadcn: the scheduler, the
  // video nodes and the consistency views all render one, and collapsing them onto
  // `neutral` would make "running" and "rejected" the same grey.
  it("covers the status set the app maps onto it", () => {
    for (const variant of ["success", "warning", "destructive", "info", "neutral"] as const) {
      expect(badgeVariants({ variant })).toContain(`cn-badge-variant-${variant}`);
    }
  });
});
