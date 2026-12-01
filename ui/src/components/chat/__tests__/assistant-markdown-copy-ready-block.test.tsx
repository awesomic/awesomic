import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "../../ui";
import { AssistantMarkdown } from "../assistant-markdown";

// linkedom's own DOMParser drops a bare `<body>` fragment, so parse it as a full document.
class FullDocumentParser {
  parseFromString(markup: string): Document {
    return parseHTML(`<!doctype html><html>${markup}</html>`).document as unknown as Document;
  }
}

function renderReply(text: string): string {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  const previous = { Node: globalThis.Node, Element: globalThis.Element, DOMParser: globalThis.DOMParser };
  Object.assign(globalThis, { Node: window.Node, Element: window.Element, DOMParser: FullDocumentParser });
  try {
    return renderToString(
      <TooltipProvider>
        <AssistantMarkdown text={text} sessionId={null} onFileClick={undefined} />
      </TooltipProvider>,
    );
  } finally {
    Object.assign(globalThis, previous);
  }
}

const SLACK_HANDOVER = [
  "Ось готовий текст для Slack:",
  "",
  "---",
  "",
  "Привіт, Олено! 👋",
  "",
  "- новий онбординг",
  "",
  "Дякую! 🙏",
  "",
  "---",
  "",
  "Якщо хочеш, можу ще раз спробувати опублікувати.",
].join("\n");

describe("assistant reply with a copy-ready block", () => {
  test("the hand-over text between two rules gets its own Copy button; intro and outro stay outside", () => {
    const html = renderReply(SLACK_HANDOVER);

    const card = /<div class="copy-ready-block relative" data-copy-ready-block="">([\s\S]*?)<button/.exec(html)?.[1];
    expect(card).toBeDefined();
    expect(card).toContain("Привіт, Олено! 👋");
    expect(card).toContain("<li>новий онбординг</li>");
    expect(card).toContain("Дякую! 🙏");
    expect(card).not.toContain("готовий текст для Slack");
    expect(card).not.toContain("Якщо хочеш");
    expect(html).toContain('aria-label="Copy text"');
    // The card replaces both rules instead of drawing them around itself.
    expect(html).not.toContain("<hr");
  });

  test("a reply that uses one rule as a divider stays plain prose", () => {
    const html = renderReply("Done.\n\n---\n\nNext steps: none.");

    expect(html).toContain("<hr");
    expect(html).not.toContain("data-copy-ready-block");
    expect(html).not.toContain('aria-label="Copy text"');
  });

  test("two rules with nothing between them draw as rules, with no empty card", () => {
    const html = renderReply("Intro\n\n---\n\n---\n\nOutro");

    expect(html.match(/<hr/g)?.length).toBe(2);
    expect(html).not.toContain("data-copy-ready-block");
  });

  test("a report whose rules divide headed sections keeps its rules and gets no card", () => {
    const html = renderReply("## Summary\n\nAll green.\n\n---\n\n## Changes\n\n- one\n\n---\n\n## Next\n\nNothing.");

    expect(html.match(/<hr/g)?.length).toBe(2);
    expect(html).not.toContain("data-copy-ready-block");
  });

  test("a section that is a table stays a report section, not a copy card", () => {
    const html = renderReply("Intro\n\n---\n\n| File | Size |\n| --- | --- |\n| a.png | 1 KB |\n\n---\n\nOutro");

    expect(html).toContain("markdown-table-scroll");
    expect(html.match(/<hr/g)?.length).toBe(2);
    expect(html).not.toContain("data-copy-ready-block");
  });
});
