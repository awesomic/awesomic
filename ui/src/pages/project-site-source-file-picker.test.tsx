import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SourceFileOption, SourceFilePreviewLink } from "./project-site-source-file-picker";

const sourceFiles = [
  { id: "site", name: "index.html", metadata: { sourcePath: "site/index.html" } },
  { id: "marketing", name: "index.html", metadata: { sourcePath: "marketing/index.html" } },
] as never;

describe("project site source file picker", () => {
  test("renders filename first and the project-relative path as visible secondary text", () => {
    const markup = renderToStaticMarkup(<SourceFileOption file={sourceFiles[0]} sourceFiles={sourceFiles} />);
    expect(markup).toContain("index.html");
    expect(markup).toContain("site/index.html");
    expect(markup.indexOf("index.html")).toBeLessThan(markup.indexOf("site/index.html"));
  });

  test("shows a root-level file name once instead of repeating it as its own path", () => {
    const rootFile = { id: "root", name: "index.html", metadata: {} } as never;
    const optionMarkup = renderToStaticMarkup(<SourceFileOption file={rootFile} sourceFiles={[rootFile] as never} />);
    const linkMarkup = renderToStaticMarkup(
      <SourceFilePreviewLink file={rootFile} sourceFiles={[rootFile] as never} />,
    );
    expect(optionMarkup.split("index.html").length - 1).toBe(1);
    expect(linkMarkup).toContain('aria-label="Preview index.html"');
    // One occurrence is the invisible aria-label; the visible name renders once.
    expect(linkMarkup.split("index.html").length - 1).toBe(2);
  });

  test("renders a single-line compact option for fixed-height select triggers", () => {
    const markup = renderToStaticMarkup(<SourceFileOption file={sourceFiles[0]} sourceFiles={sourceFiles} compact />);
    expect(markup).toContain("index.html");
    expect(markup).toContain("site/index.html");
    expect(markup).not.toContain("flex-col");
  });

  test("keeps the exact-file preview anchor outside the Radix select item", () => {
    const markup = renderToStaticMarkup(<SourceFilePreviewLink file={sourceFiles[1]} sourceFiles={sourceFiles} />);
    expect(markup).toContain('href="/api/files/marketing/download"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noreferrer"');
    expect(markup).not.toContain('data-slot="select-item"');
  });
});
