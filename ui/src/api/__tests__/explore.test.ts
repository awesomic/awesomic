import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import { ExploreFeaturedSchema } from "../explore";

const card = {
  type: "skill",
  ref: "brand-guidelines",
  title: "Brand guidelines",
  subtitle: null,
  preview: { kind: "none", url: null, poster: null },
  author: null,
  authorPrivate: false,
  models: [],
  href: "/explore/skills/brand-guidelines",
};

describe("Explore API parser", () => {
  test("accepts the case-converted featured response", () => {
    expect(v.parse(ExploreFeaturedSchema, { items: [card] })).toEqual({ items: [card] });
  });

  test("rejects invalid enums, nested values, and extra private fields", () => {
    expect(() => v.parse(ExploreFeaturedSchema, { items: [{ ...card, type: "template" }] })).toThrow(v.ValiError);
    expect(() =>
      v.parse(ExploreFeaturedSchema, { items: [{ ...card, preview: { kind: "html", url: null, poster: null } }] }),
    ).toThrow(v.ValiError);
    expect(() => v.parse(ExploreFeaturedSchema, { items: [{ ...card, ownerTeamId: "private" }] })).toThrow(v.ValiError);
  });
});
