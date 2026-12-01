import { describe, expect, it } from "bun:test";
import { resolveProjectLinkRefPath } from "../project-html-asset-ref";

describe("resolveProjectLinkRefPath", () => {
  it("resolves a sibling document against the linking document's folder", () => {
    expect(resolveProjectLinkRefPath("pipeline.md", "README.md")).toEqual({ path: "pipeline.md", folder: false });
    expect(resolveProjectLinkRefPath("pipeline.md", "crm/README.md")).toEqual({
      path: "crm/pipeline.md",
      folder: false,
    });
  });

  it("marks a reference written with a trailing slash as a folder", () => {
    expect(resolveProjectLinkRefPath("leads/", "crm/README.md")).toEqual({ path: "crm/leads", folder: true });
    expect(resolveProjectLinkRefPath("./digests/", "README.md")).toEqual({ path: "digests", folder: true });
    expect(resolveProjectLinkRefPath("../", "crm/leads/husan.md")).toEqual({ path: "crm", folder: true });
  });

  it("names the document's own folder with `./`", () => {
    expect(resolveProjectLinkRefPath("./", "crm/README.md")).toEqual({ path: "crm", folder: true });
    expect(resolveProjectLinkRefPath(".", "crm/leads/husan.md")).toEqual({ path: "crm/leads", folder: true });
  });

  it("keeps the page, drops the fragment and query", () => {
    expect(resolveProjectLinkRefPath("./leads/husan.md#log", "crm/README.md")).toEqual({
      path: "crm/leads/husan.md",
      folder: false,
    });
    expect(resolveProjectLinkRefPath("journal.md?v=2", "README.md")).toEqual({ path: "journal.md", folder: false });
  });

  it("links to HTML pages, unlike an asset reference", () => {
    expect(resolveProjectLinkRefPath("../index.html", "crm/docs/notes.md")).toEqual({
      path: "crm/index.html",
      folder: false,
    });
  });

  it("decodes the reference exactly once", () => {
    expect(resolveProjectLinkRefPath("lead%20notes.md", "README.md")).toEqual({
      path: "lead notes.md",
      folder: false,
    });
    expect(resolveProjectLinkRefPath("100%.md", "README.md")).toEqual({ path: "100%.md", folder: false });
  });

  it("rejects anything that is not a path inside the project", () => {
    for (const reference of [
      "",
      "#stages",
      "https://example.com/a.md",
      "mailto:team@example.com",
      "javascript:alert(1)",
      "//cdn.example.com/a.md",
      "/etc/passwd",
      "../outside.md",
      "%2E%2E/outside.md",
      "crm/../../outside.md",
      "./",
      ".",
      "../",
    ]) {
      expect(resolveProjectLinkRefPath(reference, "README.md")).toBeNull();
    }
  });
});
