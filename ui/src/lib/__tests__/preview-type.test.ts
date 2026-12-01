import { describe, expect, it } from "bun:test";
import { previewTypeForPath } from "../preview-type";

describe("previewTypeForPath", () => {
  it("returns none for null", () => {
    expect(previewTypeForPath(null)).toBe("none");
  });

  it("returns none for empty string", () => {
    expect(previewTypeForPath("")).toBe("none");
  });

  it("returns none for unknown extension", () => {
    expect(previewTypeForPath("file.xyz")).toBe("none");
  });

  it("returns none for no extension", () => {
    expect(previewTypeForPath("README")).toBe("none");
  });

  describe("html", () => {
    it("handles .html", () => expect(previewTypeForPath("index.html")).toBe("html"));
    it("handles .htm", () => expect(previewTypeForPath("page.htm")).toBe("html"));
    it("handles uppercase .HTML", () => expect(previewTypeForPath("PAGE.HTML")).toBe("html"));
    it("handles path with directories", () => expect(previewTypeForPath("pages/home.html")).toBe("html"));
  });

  describe("image", () => {
    it("handles .png", () => expect(previewTypeForPath("image.png")).toBe("image"));
    it("handles .jpg", () => expect(previewTypeForPath("photo.jpg")).toBe("image"));
    it("handles .jpeg", () => expect(previewTypeForPath("photo.jpeg")).toBe("image"));
    it("handles .webp", () => expect(previewTypeForPath("img.webp")).toBe("image"));
    it("handles .gif", () => expect(previewTypeForPath("anim.gif")).toBe("image"));
    it("handles .svg", () => expect(previewTypeForPath("icon.svg")).toBe("image"));
    it("handles .avif", () => expect(previewTypeForPath("img.avif")).toBe("image"));
    it("handles .ico", () => expect(previewTypeForPath("favicon.ico")).toBe("image"));
    it("handles uppercase .PNG", () => expect(previewTypeForPath("IMAGE.PNG")).toBe("image"));
    it("handles mcp__imagegen path", () => expect(previewTypeForPath("images/img-abc123.png")).toBe("image"));
  });

  describe("video", () => {
    it("handles .mp4", () => expect(previewTypeForPath("video.mp4")).toBe("video"));
    it("handles .webm", () => expect(previewTypeForPath("video.webm")).toBe("video"));
    it("handles .mov", () => expect(previewTypeForPath("clip.mov")).toBe("video"));
    it("handles .avi", () => expect(previewTypeForPath("clip.avi")).toBe("video"));
    it("handles .m4v", () => expect(previewTypeForPath("clip.m4v")).toBe("video"));
    it("handles uppercase .MP4", () => expect(previewTypeForPath("VIDEO.MP4")).toBe("video"));
  });

  describe("pdf", () => {
    it("handles .pdf", () => expect(previewTypeForPath("report.pdf")).toBe("pdf"));
    it("handles uppercase .PDF", () => expect(previewTypeForPath("DOC.PDF")).toBe("pdf"));
  });

  describe("markdown", () => {
    it("handles .md", () => expect(previewTypeForPath("report.md")).toBe("markdown"));
    it("handles .markdown", () => expect(previewTypeForPath("notes.markdown")).toBe("markdown"));
    it("handles uppercase .MD", () => expect(previewTypeForPath("README.MD")).toBe("markdown"));
  });

  describe("json", () => {
    it("handles .json", () => expect(previewTypeForPath("data.json")).toBe("json"));
    it("handles .jsonl", () => expect(previewTypeForPath("events.jsonl")).toBe("json"));
    it("handles somic-artifacts.json", () => expect(previewTypeForPath("somic-artifacts.json")).toBe("json"));
  });

  describe("code", () => {
    it("handles .ts", () => expect(previewTypeForPath("app.ts")).toBe("code"));
    it("handles .tsx", () => expect(previewTypeForPath("component.tsx")).toBe("code"));
    it("handles .js", () => expect(previewTypeForPath("script.js")).toBe("code"));
    it("handles .jsx", () => expect(previewTypeForPath("comp.jsx")).toBe("code"));
    it("handles .py", () => expect(previewTypeForPath("main.py")).toBe("code"));
    it("handles .go", () => expect(previewTypeForPath("main.go")).toBe("code"));
    it("handles .rs", () => expect(previewTypeForPath("lib.rs")).toBe("code"));
    it("handles .rb", () => expect(previewTypeForPath("app.rb")).toBe("code"));
    it("handles .php", () => expect(previewTypeForPath("index.php")).toBe("code"));
    it("handles .java", () => expect(previewTypeForPath("Main.java")).toBe("code"));
    it("handles .c", () => expect(previewTypeForPath("main.c")).toBe("code"));
    it("handles .cpp", () => expect(previewTypeForPath("app.cpp")).toBe("code"));
    it("handles .cs", () => expect(previewTypeForPath("Program.cs")).toBe("code"));
    it("handles .sh", () => expect(previewTypeForPath("run.sh")).toBe("code"));
    it("handles .sql", () => expect(previewTypeForPath("query.sql")).toBe("code"));
    it("handles .css", () => expect(previewTypeForPath("style.css")).toBe("code"));
    it("handles .scss", () => expect(previewTypeForPath("style.scss")).toBe("code"));
    it("handles .yaml", () => expect(previewTypeForPath("config.yaml")).toBe("code"));
    it("handles .yml", () => expect(previewTypeForPath("config.yml")).toBe("code"));
    it("handles .toml", () => expect(previewTypeForPath("config.toml")).toBe("code"));
    it("handles .ini", () => expect(previewTypeForPath("config.ini")).toBe("code"));
    it("handles .xml", () => expect(previewTypeForPath("data.xml")).toBe("code"));
    it("handles .txt", () => expect(previewTypeForPath("notes.txt")).toBe("code"));
    it("handles .csv", () => expect(previewTypeForPath("data.csv")).toBe("code"));
  });
});
