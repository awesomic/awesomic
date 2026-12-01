import { describe, expect, test } from "bun:test";
import { parseViewerScope, VIEWER_SCOPES } from "../viewer-scope.ts";

describe("parseViewerScope", () => {
  test("reads every scope the migration admits", () => {
    for (const scope of VIEWER_SCOPES) expect(parseViewerScope(scope)).toBe(scope);
  });

  test("an unknown value fails closed to 'own'", () => {
    expect(parseViewerScope("everyone")).toBe("own");
    expect(parseViewerScope(null)).toBe("own");
  });

  test("the scopes match the migration's CHECK", async () => {
    const up = await Bun.file("src/db/migrations/368-team-groups.sql").text();
    const members = up.match(/viewer_scope IN \(([^)]*)\)/)?.[1] ?? "";
    expect([...(members.match(/'[a-z]+'/g) ?? [])]).toEqual(VIEWER_SCOPES.map((scope) => `'${scope}'`));
  });
});
