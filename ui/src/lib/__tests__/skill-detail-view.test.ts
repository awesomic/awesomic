import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { renderMarkdown } from "../markdown";
import { extractFrontmatter, groupSkillFilesToTree, htmlToMarkdown, stripFrontmatter } from "../skill-detail-view";

function toMarkdown(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return htmlToMarkdown(document.body as unknown as HTMLElement);
}

describe("stripFrontmatter", () => {
  it("removes a leading YAML frontmatter block", () => {
    const raw = "---\nname: humanizer\ndescription: Make it human\n---\n# Heading\n\nBody text.";
    expect(stripFrontmatter(raw)).toBe("# Heading\n\nBody text.");
  });

  it("leaves content without frontmatter untouched", () => {
    const raw = "# Heading\n\n---\n\nA horizontal rule below the title.";
    expect(stripFrontmatter(raw)).toBe(raw);
  });

  it("only strips frontmatter anchored at the very start", () => {
    const raw = "Intro line\n---\nname: not-frontmatter\n---\nrest";
    expect(stripFrontmatter(raw)).toBe(raw);
  });
});

describe("extractFrontmatter", () => {
  it("returns the leading frontmatter block including its delimiters", () => {
    const raw = "---\nname: humanizer\n---\n# Heading\n\nBody.";
    const fm = extractFrontmatter(raw);
    expect(fm).toBe("---\nname: humanizer\n---\n");
    expect(fm + stripFrontmatter(raw)).toBe(raw);
  });

  it("returns an empty string when there is no frontmatter", () => {
    expect(extractFrontmatter("# Heading\n\nBody.")).toBe("");
  });
});

describe("htmlToMarkdown", () => {
  it("serializes headings, paragraphs, and inline emphasis", () => {
    expect(toMarkdown("<h1>Title</h1><p>Some <strong>bold</strong> and <em>italic</em> text.</p>")).toBe(
      "# Title\n\nSome **bold** and *italic* text.\n",
    );
  });

  it("serializes unordered and ordered lists, preserving ordinals", () => {
    expect(toMarkdown("<ul><li>one</li><li>two</li></ul>")).toBe("- one\n- two\n");
    expect(toMarkdown('<ol start="3"><li value="3">c</li><li value="4">d</li></ol>')).toBe("3. c\n4. d\n");
  });

  it("serializes fenced code blocks with their language", () => {
    expect(toMarkdown('<pre><code class="language-bash">bun run build</code></pre>')).toBe(
      "```bash\nbun run build\n```\n",
    );
  });

  it("serializes links, horizontal rules, and inline code", () => {
    expect(toMarkdown('<p>See <a href="https://x.dev">docs</a> and <code>run()</code>.</p><hr>')).toBe(
      "See [docs](https://x.dev) and `run()`.\n\n---\n",
    );
  });

  it("round-trips markdown through the renderer and back", () => {
    const source = "# Heading\n\nA paragraph with **bold**.\n\n- first\n- second";
    expect(toMarkdown(renderMarkdown(source)).trim()).toBe(source);
  });
});

describe("groupSkillFilesToTree", () => {
  it("keeps a single root file flat", () => {
    const tree = groupSkillFilesToTree([{ path: "SKILL.md" }]);
    expect(tree).toEqual([{ type: "file", name: "SKILL.md", path: "SKILL.md" }]);
  });

  it("nests folders and sorts folders before files, each alphabetically", () => {
    const tree = groupSkillFilesToTree([
      { path: "SKILL.md" },
      { path: "references/tone.md" },
      { path: "references/examples/before.md" },
      { path: "assets/logo.svg" },
    ]);
    expect(tree).toEqual([
      {
        type: "folder",
        name: "assets",
        children: [{ type: "file", name: "logo.svg", path: "assets/logo.svg" }],
      },
      {
        type: "folder",
        name: "references",
        children: [
          {
            type: "folder",
            name: "examples",
            children: [{ type: "file", name: "before.md", path: "references/examples/before.md" }],
          },
          { type: "file", name: "tone.md", path: "references/tone.md" },
        ],
      },
      { type: "file", name: "SKILL.md", path: "SKILL.md" },
    ]);
  });
});
