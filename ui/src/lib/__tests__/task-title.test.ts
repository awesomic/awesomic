import { describe, expect, it } from "bun:test";
import { buildReadableTaskTitle, buildShownTaskTitle } from "../task-title";

describe("buildReadableTaskTitle", () => {
  it("uses a clean title first", () => {
    expect(buildReadableTaskTitle({ title: "  Simple Landing Page  ", brief: "ignored" })).toBe("Simple Landing Page");
  });

  it("repairs persisted raw HTML titles with the document title", () => {
    expect(
      buildReadableTaskTitle({
        title: "```html\n<!DOCTYPE html><html><head><title>Syazi App Landing</title></head></html>",
        brief: "Build a launch page",
      }),
    ).toBe("Syazi App Landing");
  });

  it("falls back to a cleaned brief when the title is code-like", () => {
    expect(
      buildReadableTaskTitle({
        title: '```html\n<!DOCTYPE html><html lang="en"><head></head>',
        brief: "AI-first creative studio for ecommerce teams with polished templates",
      }),
    ).toBe("AI-first creative studio for ecommerce teams with polished templates");
  });

  it("shows machine paths readably, while the readable title a rename edits stays as stored", () => {
    const title = "Fix /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/ui/src/a.tsx";
    expect(buildShownTaskTitle({ title, brief: "" })).toBe("Fix ./ui/src/a.tsx");
    expect(buildReadableTaskTitle({ title, brief: "" })).toBe(title.slice(0, 80));
    expect(
      buildShownTaskTitle({ title: null, brief: "Read /vercel/sandbox/artifacts/.somic-chat-contexts/x/notes.md" }),
    ).toBe("Read chat context/x/notes.md");
  });
  it("shows a title with both a mention token and a machine path as plain text", () => {
    const title =
      "[@Ada](/projects/0e7c1a2b-0000-4000-8000-000000000000) fix /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/ui/a.ts";
    expect(buildShownTaskTitle({ title, brief: "" })).toBe("@Ada fix ./ui/a.ts");
  });
});
