import { describe, expect, test } from "bun:test";
import { isLongSubAgentReply, isShortSubAgentReply, subAgentTeaser } from "../sub-agent-teaser";

const REPORT = [
  "All five points are done in `/design-team`. The build passed, but `out/` is one small CSS change behind the source, so the next build must include it.",
  "",
  "**Build:** `bun run build` ran once and passed (exit 0).",
  "",
  "**1. Hero** (`DtHero.tsx` + CSS)",
  "- **Veil:** a white layer now sits over the meadow video.",
  "- **Text contrast:** the headline is `#09090B`.",
].join("\n");

describe("subAgentTeaser", () => {
  test("is the plain-text lead of a markdown reply: no emphasis, code ticks or list marks", () => {
    const teaser = subAgentTeaser(REPORT);
    expect(teaser?.text).toBe(
      "All five points are done in /design-team. The build passed, but out/ is one small CSS change behind the source, so the next build must include it.",
    );
    expect(teaser?.truncated).toBe(true);
    expect(teaser?.text).not.toMatch(/[*`•]/);
  });

  test("keeps whole sentences while they fit, and never exceeds the cap", () => {
    const text =
      "First sentence here. Second sentence follows. Third one is quite a lot longer than the others so it may not fit at all.";
    const teaser = subAgentTeaser(text, 60);
    expect(teaser?.text).toBe("First sentence here. Second sentence follows.");
    for (const max of [20, 60, 160]) {
      expect((subAgentTeaser(REPORT, max)?.text.length ?? 0) <= max).toBe(true);
    }
  });

  test("cuts one very long sentence at a word with an ellipsis", () => {
    const teaser = subAgentTeaser(`${"word ".repeat(80)}end`, 40);
    expect(teaser?.truncated).toBe(true);
    expect(teaser?.text.endsWith("…")).toBe(true);
    expect(teaser?.text.length).toBeLessThanOrEqual(40);
    expect(teaser?.text).not.toContain("wor…");
  });

  test("reads a one-word opener together with the next sentence", () => {
    expect(
      subAgentTeaser("Done.\n\nThe build passed and the page now loads in under a second for every visitor.", 100)
        ?.text,
    ).toBe("Done. The build passed and the page now loads in under a second for every visitor.");
  });

  test("a short reply is shown whole and is not truncated", () => {
    expect(subAgentTeaser("Found **3** bugs.")).toEqual({ text: "Found 3 bugs.", truncated: false });
  });

  test("does not split on a full stop inside a path or version", () => {
    expect(
      subAgentTeaser(
        "Edited out/index.html and bumped v1.2.3 for release, and nothing else needed to change at all today.",
        60,
      )?.text,
    ).toMatch(/^Edited out\/index\.html and bumped v1\.2\.3/);
  });

  test("drops a bare link address after its label and flattens line breaks", () => {
    expect(subAgentTeaser("See [the docs](https://example.com/a/b)\nfor details")?.text).toBe(
      "See the docs for details",
    );
  });

  test("leaves out headings' marks, tables, quotes, rules and code blocks", () => {
    expect(subAgentTeaser("## Summary\nAll five points are done.")?.text).toBe("Summary. All five points are done.");
    expect(
      subAgentTeaser("| File | Issue |\n|---|---|\n| a.ts | bug |\n\nThe table above lists the findings.")?.text,
    ).toBe("The table above lists the findings.");
    expect(subAgentTeaser("> Quoted line\nThen the answer follows.")?.text).toBe(
      "Quoted line Then the answer follows.",
    );
    expect(subAgentTeaser("```ts\nconst x = 1;\n```\nThat is the fix.")?.text).toBe("That is the fix.");
    expect(subAgentTeaser("Intro.\n\n---\n\nAfter the rule.")?.text).toBe("Intro. After the rule.");
  });

  test("drops a code block of any length, and one left open, without eating the prose after a closed one", () => {
    expect(
      subAgentTeaser("Here is the patch:\n\n```diff\n- old\n+ new\n+ more\n```\n\nIt fixes the crash.")?.text,
    ).toBe("Here is the patch: It fixes the crash.");
    expect(subAgentTeaser("```ts\nconst a = 1;\n# not a heading\nconst b = 2;\n```\nThat is the fix.")?.text).toBe(
      "That is the fix.",
    );
    expect(subAgentTeaser("Intro.\n```\nnever closed\nmore code")?.text).toBe("Intro.");
    expect(subAgentTeaser("~~~\ncode\n```\nstill code\n~~~\nAfter.")?.text).toBe("After.");
  });

  test("drops a table without outer pipes, and keeps a heading's language name", () => {
    expect(subAgentTeaser("File | Issue\n---|---\na.ts | bug\nb.ts | bug\n\nDone.")?.text).toBe("Done.");
    expect(subAgentTeaser("## Notes on C#\nThe port is done.")?.text).toBe("Notes on C#. The port is done.");
    expect(subAgentTeaser("## Summary ##\nAll done.")?.text).toBe("Summary. All done.");
  });

  test("reads quotes, CRLF, empty headings, numbered lists, tab rules and prose right after a table", () => {
    // Inline triple backticks are not a fence: the prose after them must survive.
    expect(subAgentTeaser("```npm test``` passes now.\n\nThe deploy is done.")?.text).toContain(
      "passes now. The deploy is done.",
    );
    expect(subAgentTeaser("> ```\n> const secret = 1;\n> ```\nAfter the quote.")?.text).toBe("After the quote.");
    expect(subAgentTeaser("1. Run this:\n    ```bash\n    npm test\n    ```\n2. Done.")?.text).toBe("Run this: Done.");
    expect(subAgentTeaser("#### Notes\r\nAll done.")?.text).toBe("Notes. All done.");
    expect(subAgentTeaser("## \nAll done here.")?.text).toBe("All done here.");
    expect(
      subAgentTeaser(
        "Summary of the fixes:\n\n1. Fixed the parser crash on empty input.\n2. Added retries to the uploader.\n3. Updated the README with the new retry limits and the setup steps.",
        120,
      )?.text,
    ).toBe("Summary of the fixes: Fixed the parser crash on empty input. Added retries to the uploader.");
    expect(subAgentTeaser("| A | B |\n|---|---|\n| a | b |\nDone.")?.text).toBe("Done.");
    expect(subAgentTeaser("Intro.\n-\t-\t-\nAfter.")?.text).toBe("Intro. After.");
  });

  test("reads list items as sentences, link labels without their targets, and inline triple backticks as code", () => {
    expect(subAgentTeaser("## Підсумок\n\n- Виправлено 3 помилки\n- Додано тести\n\nДеталі нижче.")?.text).toBe(
      "Підсумок. Виправлено 3 помилки. Додано тести. Деталі нижче.",
    );
    expect(subAgentTeaser("- **Veil:** a white layer\n- second item")?.text).toBe("Veil: a white layer. second item");
    expect(subAgentTeaser("Fixed it in [db.ts](src/db.ts#L12) and ![shot](a.png).")?.text).toBe(
      "Fixed it in db.ts and shot.",
    );
    expect(subAgentTeaser("```npm test``` passes now.\n\nThe deploy is done.")?.text).toBe(
      "npm test passes now. The deploy is done.",
    );
    expect(subAgentTeaser("- ```ts\n  const x = 1;\n  ```\nDone.")?.text).toBe("Done.");
  });

  test("a list-looking line inside a code block is code, and the real closer still ends it", () => {
    expect(subAgentTeaser("```text\n- ```\ncode\n```\nDone.")?.text).toBe("Done.");
  });

  test("closing brackets and quotes do not finish a list item, empty items vanish, nested link syntax reads as its label", () => {
    expect(subAgentTeaser("- Fixed (3 files)\n- Added tests")?.text).toBe("Fixed (3 files). Added tests");
    expect(
      subAgentTeaser("Виправлено 3 помилки (див. src/db.ts)\n- Додано тести (unit)\n- Оновлено README\n\nГотово.")
        ?.text,
    ).toBe("Виправлено 3 помилки (див. src/db.ts). Додано тести (unit). Оновлено README. Готово.");
    expect(subAgentTeaser('- Renamed to "Pro"\n- Updated docs')?.text).toBe('Renamed to "Pro". Updated docs');
    expect(subAgentTeaser("Shots:\n\n- ![](a.png)\n- ![](b.png)\n\nAll good")?.text).toBe("Shots: All good");
    expect(
      subAgentTeaser("See [wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and [arr[0]](src/a.ts#L1) now.")?.text,
    ).toBe("See wiki and arr[0] now.");
  });

  test("a line holding only a number is prose; an empty item still closes the line before it", () => {
    expect(subAgentTeaser("The answer is\n42.\nNext")?.text).toBe("The answer is 42. Next");
    expect(subAgentTeaser("Fixed the header\n- ![](a.png)\nLooks right")?.text).toBe("Fixed the header. Looks right");
  });

  test("a label may hold a literal bracket, and stays fast on bracket runs", () => {
    expect(subAgentTeaser("See [the `[` operator](src/parser.ts).")?.text).toBe("See the [ operator.");
    const started = performance.now();
    subAgentTeaser("[".repeat(6000));
    subAgentTeaser("[a](".repeat(1500));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a link whose target is in angle brackets reads as its label", () => {
    expect(subAgentTeaser("See [doc](<my file.md>) here")?.text).toBe("See doc here");
  });

  test("a rule alone does not make the lead look cut", () => {
    expect(subAgentTeaser("Intro.\n\n---\n\nAfter the rule.")).toEqual({
      text: "Intro. After the rule.",
      truncated: false,
    });
  });

  test("says it is truncated when a table or code block was left out, even if the words fit", () => {
    expect(subAgentTeaser("Short lead.\n\n| a | b |\n|---|---|\n| 1 | 2 |")).toEqual({
      text: "Short lead.",
      truncated: true,
    });
    expect(subAgentTeaser("Short lead.")).toEqual({ text: "Short lead.", truncated: false });
  });

  test("stays fast on hostile input", () => {
    const started = performance.now();
    subAgentTeaser(`# a${" ".repeat(5000)}b`);
    subAgentTeaser("\n".repeat(60_000));
    subAgentTeaser(" \n".repeat(30_000));
    subAgentTeaser(`${"|".repeat(50_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("never splits an emoji when it cuts", () => {
    const teaser = subAgentTeaser(`Status: ${"🚀".repeat(100)}`, 40);
    expect(teaser?.text.endsWith("…")).toBe(true);
    expect(teaser?.text.length).toBeLessThanOrEqual(40);
    expect(teaser?.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  test("returns null for an empty or markup-only reply", () => {
    expect(subAgentTeaser("| a | b |\n|---|---|")).toBeNull();
    expect(subAgentTeaser("```\ncode only\n```")).toBeNull();
    expect(subAgentTeaser("")).toBeNull();
    expect(subAgentTeaser("  \n\n ")).toBeNull();
  });
});

describe("reply length checks", () => {
  test("a short reply is one short line", () => {
    expect(isShortSubAgentReply("Found 3 bugs.")).toBe(true);
    expect(isShortSubAgentReply("a\nb")).toBe(false);
    expect(isShortSubAgentReply("x".repeat(160 + 1))).toBe(false);
  });

  test("a long reply is over the cap threshold", () => {
    expect(isLongSubAgentReply("x".repeat(2000))).toBe(false);
    expect(isLongSubAgentReply("x".repeat(2000 + 1))).toBe(true);
  });
});
