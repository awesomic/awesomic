import { describe, expect, test } from "bun:test";

import { stripSqlSourceComments, stripTypeScriptSourceComments } from "../source-comments.ts";

describe("stripTypeScriptSourceComments", () => {
  test("a line comment containing a block opener does not hide following code", () => {
    const source = [
      "const before = 1;",
      "// mentioning cursor/* in prose must not open a block comment",
      "const seam = runProviderTurn;",
      "/* grantChatSandboxProviderTokens is only documentation here */",
      "const after = 2;",
    ].join("\n");

    const stripped = stripTypeScriptSourceComments(source);

    expect(stripped.code).toContain("const seam = runProviderTurn;");
    expect(stripped.code).toContain("const after = 2;");
    expect(stripped.code).not.toContain("grantChatSandboxProviderTokens");
    expect(stripped.removedLineCount).toBe(2);
  });

  test("comment markers inside strings and templates stay literal", () => {
    const source = [
      'const quoted = "/* not a comment */";',
      "const templated = `// not a comment either`;",
      "const real = true; // trailing comment",
    ].join("\n");

    const stripped = stripTypeScriptSourceComments(source);

    expect(stripped.code).toContain('"/* not a comment */"');
    expect(stripped.code).toContain("`// not a comment either`");
    expect(stripped.code).toContain("const real = true;");
    expect(stripped.code).not.toContain("trailing comment");
  });

  test("preserves line count for source-scanning diagnostics", () => {
    const source = "const a = 1;\n/* one\n two */\nconst b = 2;\n";

    const stripped = stripTypeScriptSourceComments(source);

    expect(stripped.code.split("\n")).toHaveLength(source.split("\n").length);
    expect(stripped.inputLineCount).toBe(5);
    expect(stripped.removedLineCount).toBe(2);
    expect(stripped.removedCharacterCount).toBeGreaterThan(0);
  });
});

describe("stripSqlSourceComments", () => {
  test("a SQL line comment containing a block opener does not hide following SQL", () => {
    const source = [
      "SELECT 'before';",
      "-- mentioning /* in SQL prose must not open a block comment",
      "ALTER TABLE agent_messages ADD COLUMN fallback_summary TEXT;",
      "/* hidden maintenance note */",
      "SELECT 'after';",
    ].join("\n");

    const stripped = stripSqlSourceComments(source);

    expect(stripped.code).toContain("ALTER TABLE agent_messages ADD COLUMN fallback_summary TEXT;");
    expect(stripped.code).toContain("SELECT 'after';");
    expect(stripped.code).not.toContain("hidden maintenance note");
    expect(stripped.removedLineCount).toBe(2);
  });

  test("SQL strings and dollar-quoted bodies keep comment-looking text", () => {
    const source = [
      "SELECT '/* string */';",
      "DO $$ BEGIN RAISE NOTICE '-- body'; END $$;",
      "SELECT 1; -- real comment",
    ].join("\n");

    const stripped = stripSqlSourceComments(source);

    expect(stripped.code).toContain("'/* string */'");
    expect(stripped.code).toContain("$$ BEGIN RAISE NOTICE '-- body'; END $$");
    expect(stripped.code).toContain("SELECT 1;");
    expect(stripped.code).not.toContain("real comment");
  });
});
