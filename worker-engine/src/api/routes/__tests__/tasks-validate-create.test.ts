/**
 * Unit tests for `validateCreateBody` on `POST /tasks`. Covers
 * project_id wire format handling and title fallback derivation.
 */

import { describe, expect, test } from "bun:test";
import { deriveTaskTitleFromBrief, validateCreateBody } from "../tasks.ts";

const validUUID = "00000000-0000-0000-0000-000000000001";

describe("validateCreateBody — project_id", () => {
  test("accepts snake_case project_id (UI wire format after camelToSnake)", () => {
    const body = validateCreateBody({
      brief: "x",
      project_id: validUUID,
    });
    expect(body.projectId).toBe(validUUID);
  });

  test("accepts camelCase projectId (direct curl / test harness)", () => {
    const body = validateCreateBody({
      brief: "x",
      projectId: validUUID,
    });
    expect(body.projectId).toBe(validUUID);
  });

  test("omitted → null (task lands in auto-Inbox)", () => {
    const body = validateCreateBody({ brief: "x" });
    expect(body.projectId).toBeNull();
  });

  test("explicit null → null", () => {
    const body = validateCreateBody({ brief: "x", project_id: null });
    expect(body.projectId).toBeNull();
  });

  test("rejects non-UUID project_id", () => {
    expect(() => validateCreateBody({ brief: "x", project_id: "not-a-uuid" })).toThrow(/valid UUID/);
  });

  test("rejects non-string project_id", () => {
    expect(() => validateCreateBody({ brief: "x", project_id: 42 })).toThrow(/valid UUID/);
  });
});

describe("validateCreateBody — title fallback", () => {
  test("derives a readable title from brief when title is omitted", () => {
    const body = validateCreateBody({
      brief: "  create presentation 3 slides about Orinda  ",
      project_id: validUUID,
    });
    expect(body.title).toBe("create presentation 3 slides about Orinda");
  });

  test("keeps explicit title over brief fallback", () => {
    const body = validateCreateBody({
      title: "Orinda Deck",
      brief: "create presentation 3 slides about Orinda",
      project_id: validUUID,
    });
    expect(body.title).toBe("Orinda Deck");
  });

  test("clips very long fallback titles", () => {
    const title = deriveTaskTitleFromBrief("A".repeat(120));
    expect(title).toHaveLength(72);
    expect(title?.endsWith("...")).toBe(true);
  });

  test("a fallback title shows a tagged teammate as @name, not the token", () => {
    expect(deriveTaskTitleFromBrief("Ask [@Ann](/u/7c9e6679-7425-40de-944b-e07fc1f90ae7) for the logo")).toBe(
      "Ask @Ann for the logo",
    );
  });
});
