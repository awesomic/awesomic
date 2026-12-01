import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { StyleScope } from "@/components/ui/style-scope";
import { ProjectCover, projectCoverGlyph } from "../project-cover";

describe("projectCoverGlyph", () => {
  test("the Inbox always shows the inbox glyph", () => {
    expect(projectCoverGlyph(true, ["image"])).toBe("inbox");
    expect(projectCoverGlyph(true, undefined)).toBe("inbox");
  });

  test("a project with no generations shows a folder", () => {
    expect(projectCoverGlyph(false, undefined)).toBe("empty");
  });

  test("the first stored content kind picks the glyph", () => {
    expect(projectCoverGlyph(false, ["html", "image"])).toBe("html");
    expect(projectCoverGlyph(false, ["image"])).toBe("image");
    expect(projectCoverGlyph(false, ["data"])).toBe("data");
    expect(projectCoverGlyph(false, ["video"])).toBe("video");
    expect(projectCoverGlyph(false, ["code"])).toBe("code");
  });

  test("markdown, pdf, an unknown kind or no kinds read as a document", () => {
    expect(projectCoverGlyph(false, ["markdown"])).toBe("document");
    expect(projectCoverGlyph(false, ["pdf"])).toBe("document");
    expect(projectCoverGlyph(false, ["slides-v2"])).toBe("document");
    expect(projectCoverGlyph(false, [])).toBe("document");
  });
});

describe("ProjectCover glyph on the Maia Projects page", () => {
  const renderOnMaia = (props: Parameters<typeof ProjectCover>[0]) =>
    renderToString(
      <StyleScope style="maia">
        <ProjectCover {...props} />
      </StyleScope>,
    );

  test("an empty project shows the sidebar's Projects folder on the card and in the list", () => {
    expect(renderOnMaia({})).toContain("lucide-folder");
    expect(renderOnMaia({ compact: true })).toContain("lucide-folder");
  });

  test("content glyphs stay Hugeicons", () => {
    expect(renderOnMaia({ contentKinds: ["image"] })).not.toContain("lucide-");
    expect(renderOnMaia({ inbox: true })).not.toContain("lucide-");
  });
});
