import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buttonVariants } from "../button";

// See Badge.test.ts: the Mira cva owns variant -> marker, mira.css owns marker -> style.
const miraCss = readFileSync(resolve(import.meta.dir, "../../../styles/mira.css"), "utf8");
const maiaCss = readFileSync(resolve(import.meta.dir, "../../../styles/maia.css"), "utf8");

const VARIANTS = [
  "default",
  "outline",
  "secondary",
  "ghost",
  "destructive",
  "link",
  "chip",
  "chip-quiet",
  "link-inline",
  "row",
  "list-row",
  "quote",
] as const;
const SIZES = ["default", "xs", "sm", "lg", "icon", "icon-xs", "icon-sm", "icon-lg"] as const;

describe("buttonVariants", () => {
  it("emits the base marker plus the defaults", () => {
    const cls = buttonVariants({});
    expect(cls).toContain("cn-button");
    expect(cls).toContain("cn-button-variant-default");
    expect(cls).toContain("cn-button-size-default");
  });

  it("emits a marker for every variant, and mira.css and maia.css style it", () => {
    for (const variant of VARIANTS) {
      expect(buttonVariants({ variant })).toContain(`cn-button-variant-${variant}`);
      expect(miraCss).toContain(`.cn-button-variant-${variant}:not(:where(.style-maia *)) {`);
      expect(maiaCss).toContain(`.cn-button-variant-${variant} {`);
    }
  });

  it("emits a marker for every size, and mira.css and maia.css style it", () => {
    for (const size of SIZES) {
      expect(buttonVariants({ size })).toContain(`cn-button-size-${size}`);
      expect(miraCss).toContain(`.cn-button-size-${size}:not(:where(.style-maia *)) {`);
      expect(maiaCss).toContain(`.cn-button-size-${size} {`);
    }
  });

  // These stay in the cva rather than the stylesheet, so a call-site `className` can
  // still override them through tailwind-merge.
  it("keeps the disabled state out of the marker layer", () => {
    const cls = buttonVariants({});
    expect(cls).toContain("disabled:opacity-50");
    expect(cls).toContain("disabled:pointer-events-none");
  });
});
