import { describe, expect, test } from "bun:test";
import { splitForumTextLinks } from "../forum-link-previews";
import { linkifyBareUrls, renderMarkdown } from "../markdown";
import { splitBareHttpUrls } from "../url-metadata";

// A backtick is never part of a URL (RFC 3986 requires it percent-encoded), so a
// URL quoted in a code span must stop before the closing backtick. Every
// bare-URL scanner that turns chat or forum text into links shares that rule;
// otherwise the link points at `…/%60` and the code span falls apart.
const URL = "https://generated-site-48b3f7b9.sites.example.com/";
const QUOTED = `The page works for everyone from \`${URL}\`.`;

describe("a URL quoted in a code span stops before the backtick", () => {
  test("assistant markdown links the URL inside the code span", () => {
    const html = renderMarkdown(linkifyBareUrls(QUOTED));
    expect(html).toContain(`<code><a href="${URL}" target="_blank" rel="noreferrer noopener">${URL}</a></code>`);
    expect(html).not.toContain("`");
    expect(html).not.toContain("%60");
  });

  test("a URL with no trailing slash keeps its code span too", () => {
    const html = renderMarkdown(linkifyBareUrls("Open `https://example.com/page` now"));
    expect(html).toContain('<code><a href="https://example.com/page"');
    expect(html).not.toContain("`");
  });

  test("user message text links only the URL", () => {
    const urls = splitBareHttpUrls(QUOTED).flatMap((segment) => (segment.kind === "url" ? [segment.text] : []));
    expect(urls).toEqual([URL]);
  });

  test("forum post text links only the URL", () => {
    const urls = splitForumTextLinks(QUOTED).flatMap((segment) => (segment.kind === "link" ? [segment.url] : []));
    expect(urls).toEqual([URL]);
  });
});
