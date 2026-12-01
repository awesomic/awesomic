import { describe, expect, test } from "bun:test";
import { mimeFromPath } from "../mime-detect.ts";

describe("mimeFromPath", () => {
  test("HTML variants", () => {
    expect(mimeFromPath("index.html")).toBe("text/html");
    expect(mimeFromPath("page.htm")).toBe("text/html");
    expect(mimeFromPath("INDEX.HTML")).toBe("text/html");
    expect(mimeFromPath("slides/slide-01/index.html")).toBe("text/html");
  });

  test("Markdown variants", () => {
    expect(mimeFromPath("report.md")).toBe("text/markdown");
    expect(mimeFromPath("notes.markdown")).toBe("text/markdown");
    expect(mimeFromPath("README.MD")).toBe("text/markdown");
  });

  test("JSON variants", () => {
    expect(mimeFromPath("data.json")).toBe("application/json");
    expect(mimeFromPath("stream.jsonl")).toBe("application/json");
  });

  test("CSV", () => {
    expect(mimeFromPath("results.csv")).toBe("text/csv");
  });

  test("plain text", () => {
    expect(mimeFromPath("notes.txt")).toBe("text/plain");
  });

  test("JavaScript variants", () => {
    expect(mimeFromPath("app.js")).toBe("application/javascript");
    expect(mimeFromPath("module.mjs")).toBe("application/javascript");
  });

  test("TypeScript variants", () => {
    expect(mimeFromPath("lib.ts")).toBe("application/typescript");
    expect(mimeFromPath("component.tsx")).toBe("application/typescript");
  });

  test("CSS", () => {
    expect(mimeFromPath("styles.css")).toBe("text/css");
  });

  test("image types", () => {
    expect(mimeFromPath("logo.svg")).toBe("image/svg+xml");
    expect(mimeFromPath("hero.png")).toBe("image/png");
    expect(mimeFromPath("photo.jpg")).toBe("image/jpeg");
    expect(mimeFromPath("photo.jpeg")).toBe("image/jpeg");
    expect(mimeFromPath("image.webp")).toBe("image/webp");
  });

  test("PDF", () => {
    expect(mimeFromPath("report.pdf")).toBe("application/pdf");
  });

  test("archive types", () => {
    expect(mimeFromPath("archive.zip")).toBe("application/zip");
  });

  test("video types", () => {
    expect(mimeFromPath("clip.mp4")).toBe("video/mp4");
    expect(mimeFromPath("clip.webm")).toBe("video/webm");
  });

  test("unknown extension falls back to octet-stream", () => {
    expect(mimeFromPath("binary.bin")).toBe("application/octet-stream");
    expect(mimeFromPath("no-extension")).toBe("application/octet-stream");
  });

  test("path with directories", () => {
    expect(mimeFromPath("images/hero.png")).toBe("image/png");
    expect(mimeFromPath("assets/styles/main.css")).toBe("text/css");
  });
});
