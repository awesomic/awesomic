import { describe, expect, test } from "bun:test";
import { markdownToPlainText, ruleEnclosedCopyTexts } from "../copy-ready-sections";
import { linkifyBareUrls, renderMarkdown } from "../markdown";

const SLACK_HANDOVER = [
  "Ось готовий текст для Slack:",
  "",
  "---",
  "",
  "Привіт, Олено! 👋",
  "Підсумок по **релізу**:",
  "",
  "- новий онбординг",
  "* фікс оплати — [деталі](https://example.com/pr/1)",
  "",
  "1. Перевір staging",
  "2. Дай `go` до п'ятниці",
  "",
  "Дякую! 🙏",
  "",
  "---",
  "",
  "Якщо хочеш, можу ще раз спробувати опублікувати.",
].join("\n");

describe("copy-ready sections between two horizontal rules", () => {
  test("a Slack hand-over copies only the message, with its lines, lists and emoji intact", () => {
    expect(ruleEnclosedCopyTexts(SLACK_HANDOVER)).toEqual([
      [
        "Привіт, Олено! 👋",
        "Підсумок по релізу:",
        "",
        "• новий онбординг",
        "• фікс оплати — деталі (https://example.com/pr/1)",
        "",
        "1. Перевір staging",
        "2. Дай go до п'ятниці",
        "",
        "Дякую! 🙏",
      ].join("\n"),
    ]);
  });

  test("a reply with a single rule has nothing enclosed to copy", () => {
    expect(ruleEnclosedCopyTexts("Intro\n\n---\n\nOutro")).toEqual([]);
  });

  test("three rules enclose two separate drafts, each copied on its own", () => {
    expect(ruleEnclosedCopyTexts("Two options:\n---\nDraft A\n---\nDraft B\n---\nPick one.")).toEqual([
      "Draft A",
      "Draft B",
    ]);
  });

  test("a rule inside a code fence is code, not a section boundary", () => {
    const reply = "Intro\n---\n```yaml\nkey: 1\n---\nkey: 2\n```\n---\nOutro";
    expect(ruleEnclosedCopyTexts(reply)).toEqual(["key: 1\n---\nkey: 2"]);
  });

  test("two adjacent rules enclose an empty section", () => {
    expect(ruleEnclosedCopyTexts("Intro\n---\n\n---\nOutro")).toEqual([""]);
  });
});

describe("markdown as pasteable plain text", () => {
  test("drops heading marks and keeps a bare link once", () => {
    expect(markdownToPlainText("## Subject\nSee [https://a.dev](https://a.dev)")).toBe("Subject\nSee https://a.dev");
  });

  test("strips emphasis marks but keeps literal asterisks as written", () => {
    expect(markdownToPlainText("*Note:* 5 * 3 * 2 = 30, rated 4* by **two** people")).toBe(
      "Note: 5 * 3 * 2 = 30, rated 4* by two people",
    );
  });

  test("keeps text that shares a line with a fence, and the indent of a nested bullet", () => {
    expect(markdownToPlainText("Run this: ```sh\nbun test\n```\nthen\n  - nested")).toBe(
      "Run this:\nbun test\nthen\n  • nested",
    );
  });

  test("reads links the way the renderer does: titles, parentheses in the address, sandbox paths", () => {
    expect(markdownToPlainText('[Doc](https://a.dev/x "Title") and [Wiki](https://w.org/Foo_(bar))')).toBe(
      "Doc (https://a.dev/x) and Wiki (https://w.org/Foo_(bar))",
    );
    expect(markdownToPlainText("[report](sandbox:/workspace/report.md)")).toBe("report (/workspace/report.md)");
  });
});

describe("copy text from real replies", () => {
  test("Windows line endings still copy bullets as bullets", () => {
    expect(ruleEnclosedCopyTexts("Intro\r\n---\r\n- one\r\n  - two\r\n* three\r\n---\r\nOut")).toEqual([
      "• one\n  • two\n• three",
    ]);
  });

  test("a URL inside a code block copies as written, after the chat linkifies the reply", () => {
    const source = linkifyBareUrls("a\n---\n```\ncurl https://x.dev/a\n```\nsee https://y.dev\n---\nb");
    expect(ruleEnclosedCopyTexts(source)).toEqual(["curl https://x.dev/a\nsee https://y.dev"]);
  });

  test("text after a closing fence starts its own line", () => {
    expect(markdownToPlainText("```\ncode\n``` tail")).toBe("code\ntail");
  });
});

describe("source sections line up with the rules the chat renders", () => {
  const replies = [
    SLACK_HANDOVER,
    SLACK_HANDOVER.replaceAll("\n", "\r\n"),
    "Intro\n---\n```yaml\na: 1\n---\n```\n---\nOutro",
    "Intro\n---\n```\nunclosed fence while streaming\n---\nmore",
    "| a | b |\n|---|---|\n| 1 | 2 |\n---\nBody\n---\nEnd",
    "see https://x.dev/```\n---\n```\n---\nq",
    "  ---  \nindented rule\n-----\n- - -\nnot a rule\n---",
    "Heading\n---\nunderlined heading reads as a rule\n---",
  ];

  for (const [index, reply] of replies.entries()) {
    test(`reply ${index + 1}: one copy text per pair of rendered rules`, () => {
      const source = linkifyBareUrls(reply);
      const renderedRules = renderMarkdown(source, { images: true }).match(/<hr>/g)?.length ?? 0;
      expect(ruleEnclosedCopyTexts(source).length).toBe(Math.max(0, renderedRules - 1));
    });
  }
});
