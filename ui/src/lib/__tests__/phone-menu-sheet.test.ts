/**
 * The phone menu is a `Sheet`, and the sheet primitive ships no position. When
 * only page-level rules pinned it, a menu opened from a page they did not cover
 * (a chat) rendered in flow, below the bottom of the screen, on every phone.
 */

import { describe, expect, test } from "bun:test";
import { PHONE_SHEET_CLASS } from "../../components/ui/sidebar";

const classes = PHONE_SHEET_CLASS.split(/\s+/);

describe("the phone menu sheet", () => {
  test("pins itself to the screen on every page", () => {
    for (const name of ["fixed", "inset-y-0", "inset-x-0", "z-50", "flex", "flex-col"]) {
      expect(classes, name).toContain(name);
    }
  });

  test("opens as a side panel wherever the screen is wide: upright iPad mini, any phone held sideways", () => {
    for (const variant of ["phone-wide", "phone-landscape"]) {
      expect(classes).toContain(`${variant}:right-auto`);
      expect(classes).toContain(`${variant}:w-96`);
    }
  });
});
