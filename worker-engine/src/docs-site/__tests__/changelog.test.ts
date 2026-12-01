import { describe, expect, test } from "bun:test";
import { DocsChangelogValidationError, parseDocsChangelog } from "../changelog";

const VALID = `# Studio Docs changelog

## 2026-07-28

- Added one guide.
- Improved navigation.
`;

describe("Studio Docs changelog", () => {
  test("parses dated user-facing entries deterministically", () => {
    expect(parseDocsChangelog(VALID)).toEqual({
      title: "Studio Docs changelog",
      entries: [{ date: "2026-07-28", items: ["Added one guide.", "Improved navigation."] }],
    });
  });

  test.each([
    ["raw HTML", VALID.replace("Added one guide.", "<script>bad</script>")],
    ["invalid date", VALID.replace("2026-07-28", "soon")],
    ["duplicate date", `${VALID}\n## 2026-07-28\n\n- Again.\n`],
    ["unsupported body", VALID.replace("- Added one guide.", "Paragraph.")],
  ])("rejects %s", (_label, source) => {
    expect(() => parseDocsChangelog(source)).toThrow(DocsChangelogValidationError);
  });
});
