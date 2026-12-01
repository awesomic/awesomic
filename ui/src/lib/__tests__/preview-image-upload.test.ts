import { describe, expect, it } from "bun:test";
import { buildImageEditPaths, imageExtension } from "../preview-image-upload";

describe("imageExtension", () => {
  it("takes the lowercased extension from the filename", () => {
    expect(imageExtension("Hero.PNG")).toBe("png");
    expect(imageExtension("photo.jpeg")).toBe("jpeg");
  });

  it("falls back to png when there is no usable extension", () => {
    expect(imageExtension("noext")).toBe("png");
    expect(imageExtension("trailing.")).toBe("png");
  });

  it("strips non-alphanumeric junk from the extension", () => {
    expect(imageExtension("a.pn g?")).toBe("png");
  });
});

describe("buildImageEditPaths", () => {
  it("uploads next to a root-level HTML file", () => {
    expect(buildImageEditPaths("index.html", "hero.png", "abc")).toEqual({
      uploadPath: "somic-edits/abc.png",
      srcRef: "somic-edits/abc.png",
    });
  });

  it("uploads next to a nested HTML file, keeping the ref file-relative", () => {
    expect(buildImageEditPaths("pages/home.html", "p.JPG", "id1")).toEqual({
      uploadPath: "pages/somic-edits/id1.jpg",
      srcRef: "somic-edits/id1.jpg",
    });
  });
});
