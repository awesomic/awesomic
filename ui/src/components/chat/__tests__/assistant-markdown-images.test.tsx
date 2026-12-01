import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { renderSafeMarkdownNode } from "../assistant-markdown";

function render(
  markup: string,
  options: { sessionId?: string | null; richImagePaths?: ReadonlySet<string> } = {},
): { html: string; inlineImagePaths: Set<string> } {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, {
    Node: window.Node,
    Element: window.Element,
  });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  const inlineImagePaths = new Set<string>();
  const html = renderToString(
    renderSafeMarkdownNode(node as unknown as ChildNode, "image", {
      sessionId: options.sessionId === undefined ? "session-1" : options.sessionId,
      onFileClick: undefined,
      inlineImagePaths,
      ...(options.richImagePaths ? { richImagePaths: options.richImagePaths } : {}),
    }),
  );
  return { html, inlineImagePaths };
}

describe("assistant inline images", () => {
  test("shows a project image inline as a button that opens the full-screen viewer", () => {
    const { html, inlineImagePaths } = render('<p><img src="images/hero.png" alt="Hero shot"></p>');

    expect(html).toContain('aria-label="Open Hero shot full screen"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("/agent/sessions/session-1/files/images/hero.png");
    expect(html).toContain('alt="Hero shot"');
    expect([...inlineImagePaths]).toEqual(["images/hero.png"]);
  });

  test("resolves an absolute sandbox path to its project-relative file", () => {
    const { inlineImagePaths } = render(
      '<p><img src="/vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-3302a7b80f23/delivery/after.png" alt=""></p>',
    );
    expect([...inlineImagePaths]).toEqual(["delivery/after.png"]);
  });

  test("keeps a web image as a link so a reply cannot make the browser fetch another host unasked", () => {
    for (const src of ["https://cdn.example.com/chart.png?d=secret", "http://intranet.local/a.png"]) {
      const { html, inlineImagePaths } = render(`<p><img src="${src}" alt="Chart"></p>`);
      expect(html).not.toContain(`<img src="${src.replace("&", "&amp;")}"`);
      expect(html).not.toContain("<button");
      expect(html).toContain(`href="${src.replace("&", "&amp;")}"`);
      expect(html).toContain("Chart");
      expect(inlineImagePaths.size).toBe(0);
    }
  });

  test("falls back to the alt text when there is no session to read files from", () => {
    const { html, inlineImagePaths } = render('<p><img src="images/hero.png" alt="Hero shot"></p>', {
      sessionId: null,
    });
    expect(html).not.toContain("<button");
    expect(html).toContain("Hero shot");
    expect(inlineImagePaths.size).toBe(0);
  });

  test("does not repeat an image the reply's generated-image card already shows", () => {
    const { html, inlineImagePaths } = render('<p><img src="images/gen.png" alt="Generated"></p>', {
      richImagePaths: new Set(["images/gen.png"]),
    });
    expect(html).not.toContain("<button");
    expect(html).toContain("Generated");
    expect(inlineImagePaths.size).toBe(0);
  });

  test("shows an image inside a link as its alt text, never a button inside the link", () => {
    const { html, inlineImagePaths } = render(
      '<p><a href="https://example.com"><img src="images/logo.png" alt="Logo"></a></p>',
    );
    expect(html).not.toContain("<button");
    expect(html).toContain("Logo");
    expect(inlineImagePaths.size).toBe(0);
    expect(render('<p><a href="https://example.com"><img src="images/logo.png" alt=""></a></p>').html).toContain(
      "images/logo.png",
    );
  });

  test("shows images on consecutive lines as one gallery of square tiles", () => {
    const { html, inlineImagePaths } = render(
      '<p><img src="shots/before.png" alt="Before">\n<img src="shots/after.png" alt="After"></p>',
    );
    expect(html).not.toMatch(/<p[ >]/);
    expect(html).toContain("grid-cols-2");
    expect(html).toContain('aria-label="Open Before full screen"');
    expect(html).toContain('aria-label="Open After full screen"');
    expect(html.match(/cn-button-variant-media[^"]*aspect-square/g)?.length).toBe(2);
    expect([...inlineImagePaths]).toEqual(["shots/before.png", "shots/after.png"]);
  });

  test("gives a lone image its own block at its natural shape, not a grid cell", () => {
    const { html } = render('<p><img src="shots/hero.png" alt="Hero"></p>');
    expect(html).not.toMatch(/<p[ >]/);
    expect(html).not.toContain("grid-cols");
    expect(html).not.toContain("aspect-square");
    expect(html).toContain("cn-button-variant-media");
  });

  test("keeps a paragraph that mixes text and an image as prose", () => {
    const { html, inlineImagePaths } = render('<p>Before: <img src="shots/before.png" alt="Before"></p>');
    expect(html).toContain("<p>");
    expect(html).not.toContain("grid-cols");
    expect([...inlineImagePaths]).toEqual(["shots/before.png"]);
  });

  test("keeps a set with a web image as prose so the web image stays a link", () => {
    const { html, inlineImagePaths } = render(
      '<p><img src="shots/before.png" alt="Before">\n<img src="https://cdn.example.com/a.png" alt="Remote"></p>',
    );
    expect(html).toContain("<p>");
    expect(html).not.toContain("grid-cols");
    expect(html).toContain('href="https://cdn.example.com/a.png"');
    expect([...inlineImagePaths]).toEqual(["shots/before.png"]);
  });

  test("plays an embedded project video inline in the same frame, never as a gallery tile", () => {
    const { html, inlineImagePaths } = render('<p><img src="clips/demo.mp4" alt="Demo"></p>');
    expect(html).toContain("<video");
    // A block span keeps the video valid inside the reply's paragraph.
    expect(html).not.toMatch(/<p[ >][\s\S]*<div/);
    expect(html).toContain("/agent/sessions/session-1/files/clips/demo.mp4");
    expect(html).toContain('aria-label="Demo"');
    expect(html).toContain("rounded-xl");
    expect(html).not.toContain("grid-cols");
    expect([...inlineImagePaths]).toEqual(["clips/demo.mp4"]);
  });
});
