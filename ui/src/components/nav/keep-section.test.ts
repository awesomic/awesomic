import { expect, test } from "bun:test";
import { keepSectionState, keptSection } from "./keep-section";

test("a kept section round-trips through location state", () => {
  expect(keptSection(keepSectionState("tasks"))).toBe("tasks");
});

test("anything else keeps nothing", () => {
  expect(keptSection(null)).toBeNull();
  expect(keptSection(undefined)).toBeNull();
  expect(keptSection({ keepSection: "nowhere" })).toBeNull();
  expect(keptSection({ newTask: true })).toBeNull();
});
