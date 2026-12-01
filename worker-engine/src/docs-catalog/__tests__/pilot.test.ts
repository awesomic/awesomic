import { describe, expect, test } from "bun:test";
import {
  DOCS_PILOT_CAPABILITIES,
  DOCS_PILOT_CAPABILITY_IDS,
  DOCS_PILOT_CATEGORIES,
  type DocsAvailability,
  docsCapabilityRoute,
  docsRawCapabilityRoute,
} from "../pilot";

describe("Studio Docs pilot contract", () => {
  test("pins the ordered 18-article corpus and category partition", () => {
    expect(new Set(DOCS_PILOT_CAPABILITY_IDS).size).toBe(DOCS_PILOT_CAPABILITIES.length);
    expect(DOCS_PILOT_CATEGORIES.flatMap(({ capabilityIds }) => capabilityIds)).toEqual([...DOCS_PILOT_CAPABILITY_IDS]);
  });

  test("derives stable human and raw routes from every capability id", () => {
    for (const id of DOCS_PILOT_CAPABILITY_IDS) {
      expect(docsCapabilityRoute(id)).toBe(`/docs/capabilities/${id}`);
      expect(docsRawCapabilityRoute(id)).toBe(`/docs/raw/capabilities/${id}.md`);
    }
  });

  test("keeps applicability metadata descriptive rather than authorization-shaped", () => {
    expect(
      DOCS_PILOT_CAPABILITIES.every(({ availability }) => {
        const described = availability as DocsAvailability;
        return (
          described.kind === "all" ||
          (described.plans.length > 0 && described.plans.every((plan) => ["starter", "pro", "studio"].includes(plan)))
        );
      }),
    ).toBe(true);
  });
});
