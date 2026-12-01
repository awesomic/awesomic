import { describe, expect, test } from "bun:test";
import { buildSkillsRouteEntries } from "../server-route-skills-entries.ts";

describe("skills route registry", () => {
  test("preserves route ids while making only public reads optional-auth", () => {
    const handler = async () => new Response(null);
    const entries = buildSkillsRouteEntries(
      new Proxy(
        {},
        {
          get: () => handler,
        },
      ),
    ).filter((entry) => entry !== false && entry != null);
    expect(entries.map(({ id, access }) => [id, access])).toEqual([
      ["skills.list", "optional-auth"],
      ["skills.create", "auth"],
      ["skills.update", "auth"],
      ["skills.files", "optional-auth"],
      ["skills.like", "auth"],
      ["skills.unlike", "auth"],
      ["skills.bindings", "auth"],
      ["skills.bindings.list", "auth"],
      ["skills.bindings.unbind", "auth"],
      ["skills.cover.put", "auth"],
      ["skills.cover.delete", "auth"],
      ["skills.cover.asset", "optional-auth"],
      ["skills.get", "optional-auth"],
    ]);
  });
});
