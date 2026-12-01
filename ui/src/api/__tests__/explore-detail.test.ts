import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import { ExploreAppDetailSchema } from "../explore-detail";

describe("explore app detail boundary", () => {
  test("accepts the exact actions and triggers contract", () => {
    expect(
      v.parse(ExploreAppDetailSchema, {
        toolkit: "slack",
        actions: [{ name: "Send message", description: "Send a message to a channel." }],
        triggers: [{ name: "New mention", description: "Runs when someone mentions you." }],
      }),
    ).toEqual({
      toolkit: "slack",
      actions: [{ name: "Send message", description: "Send a message to a channel." }],
      triggers: [{ name: "New mention", description: "Runs when someone mentions you." }],
    });
  });

  test("rejects extra provider fields instead of carrying them into the UI", () => {
    expect(() =>
      v.parse(ExploreAppDetailSchema, { toolkit: "slack", actions: [], triggers: [], secret: "nope" }),
    ).toThrow();
  });
});
