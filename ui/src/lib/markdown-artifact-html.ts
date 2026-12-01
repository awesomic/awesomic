import { MARKDOWN_TABLE_SCROLL_CLASS, renderMarkdown } from "./markdown";

/**
 * A generated Markdown file as the standalone page its preview iframe shows. The page
 * is isolated from the app's CSS, so it carries its own styles — tables included: the
 * same whole-word cells and sideways-scroll region as Markdown everywhere else.
 */
export function buildMarkdownArtifactHtml(markdownSource: string): string {
  const inner = renderMarkdown(markdownSource);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    :root { color-scheme: light; } html, body { margin: 0; }
    body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; font-size: 14px;
      line-height: 1.55; color: #1f1f1f; background: #fff; padding: 32px 40px; max-width: 720px; margin: 0 auto; }
    h1, h2, h3 { font-weight: 600; line-height: 1.25; margin: 1.4em 0 0.5em; }
    h1 { font-size: 1.6em; } h2 { font-size: 1.3em; } h3 { font-size: 1.1em; }
    p, ul, ol { margin: 0.6em 0; } ul, ol { padding-left: 22px; }
    code { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.92em; background: #f4f4f4; border-radius: 3px; padding: 0 4px; }
    pre { background: #f4f4f4; border-radius: 6px; padding: 12px 16px; overflow-x: auto; } pre code { background: none; padding: 0; }
    a { color: #2b6cb0; }
    blockquote { margin: 0.8em 0; padding-left: 12px; border-left: 3px solid #e2e2e2; color: #555; }
    .${MARKDOWN_TABLE_SCROLL_CLASS} { max-width: 100%; overflow-x: auto; overscroll-behavior-x: contain; margin: 1em 0; container-type: inline-size; }
    .${MARKDOWN_TABLE_SCROLL_CLASS} > table { border-collapse: collapse; font-size: 0.94em; line-height: 1.5; }
    .${MARKDOWN_TABLE_SCROLL_CLASS} :is(th, td) { border: 1px solid #e2e2e2; padding: 0.55em 0.75em; text-align: left; vertical-align: top; overflow-wrap: break-word; word-break: normal; }
    .${MARKDOWN_TABLE_SCROLL_CLASS} th { background: #f7f7f7; font-weight: 600; }
    @container (width < 36rem) {
      .${MARKDOWN_TABLE_SCROLL_CLASS} > table:has(tr > :nth-child(3)) { min-width: 36rem; }
      .${MARKDOWN_TABLE_SCROLL_CLASS} > table:has(tr > :nth-child(4)) { min-width: 44rem; }
      .${MARKDOWN_TABLE_SCROLL_CLASS} > table:has(tr > :nth-child(5)) { min-width: 52rem; }
    }
  </style></head><body>${inner}</body></html>`;
}
