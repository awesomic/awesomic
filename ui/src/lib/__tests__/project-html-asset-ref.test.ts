import { describe, expect, it } from "bun:test";
import type { ProjectFile } from "../../api/files";
import type { ProjectFolder } from "../../api/folders";
import { resolveProjectFileForHtmlRef } from "../project-html-asset-ref";

function file(overrides: Partial<ProjectFile>): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: "index.html",
    mimeType: "text/html",
    sizeBytes: 12,
    storagePath: "teams/team-1/projects/project-1/files/index.html",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

/** A file whose project-relative path comes from the `metadata.source_path` stamp. */
function stamped(id: string, sourcePath: string, overrides: Partial<ProjectFile> = {}): ProjectFile {
  return file({
    id,
    name: sourcePath.split("/").pop() ?? sourcePath,
    metadata: { sourcePath },
    storagePath: `teams/team-1/projects/project-1/files/${id}`,
    ...overrides,
  });
}

function folder(id: string, name: string, parentFolderId: string | null = null): ProjectFolder {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("resolveProjectFileForHtmlRef", () => {
  describe("the job: a page shows an image that lives in a subfolder", () => {
    it("resolves a nested ref from a root page (the #2001 regression)", () => {
      const page = stamped("html", "index.html");
      const logo = stamped("logo", "images/logo.png");

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, logo])?.id).toBe("logo");
    });

    it("resolves a deep nested ref", () => {
      const page = stamped("html", "index.html");
      const icon = stamped("icon", "assets/icons/social/x.svg");

      expect(resolveProjectFileForHtmlRef("assets/icons/social/x.svg", page, [page, icon])?.id).toBe("icon");
    });

    it("resolves a parent-relative ref from a page inside a folder", () => {
      const page = stamped("html", "slides/slide-01.html");
      const hero = stamped("hero", "images/hero.png");

      expect(resolveProjectFileForHtmlRef("../images/hero.png", page, [page, hero])?.id).toBe("hero");
    });

    it("joins a same-folder ref against the page directory, not the project root", () => {
      const page = stamped("html", "slides/slide-01.html");
      const nested = stamped("nested", "slides/styles.css");
      const rootDecoy = stamped("root-decoy", "styles.css");

      expect(resolveProjectFileForHtmlRef("styles.css", page, [page, nested, rootDecoy])?.id).toBe("nested");
    });

    it("still resolves a plain sibling ref written with ./ and a cache-busting query", () => {
      const page = stamped("html", "index.html");
      const css = stamped("css", "styles.css");

      expect(resolveProjectFileForHtmlRef("./styles.css?v=1", page, [page, css])?.id).toBe("css");
    });
  });

  describe('replaces artifact-preview-html\'s "rejects cross-folder asset references"', () => {
    // That test pinned the bug: the old resolver kept only a ref's last segment
    // and required the asset to sit in the page's own folder, so it asserted
    // null for every cross-folder ref and called that the contract. The rule is
    // not "reject cross-folder" — it is "resolve the path the ref actually
    // names". A ref that names another folder resolves; a bare basename does
    // not silently reach into one.
    const folders = [folder("folder-1", "pages"), folder("folder-2", "shared")];
    const page = file({
      id: "html",
      name: "product.html",
      parentFolderId: "folder-1",
      storagePath: "storage/page",
    });
    const css = file({
      id: "css",
      name: "styles.css",
      parentFolderId: "folder-2",
      storagePath: "storage/css",
    });
    const files = [page, css];

    it("still rejects an external ref", () => {
      expect(resolveProjectFileForHtmlRef("https://example.com/styles.css", page, files, folders)).toBe(null);
    });

    it("rejects a bare basename that names no file in the page's own folder", () => {
      expect(resolveProjectFileForHtmlRef("styles.css", page, files, folders)).toBe(null);
    });

    it("resolves the cross-folder ref the old rule could never express", () => {
      expect(resolveProjectFileForHtmlRef("../shared/styles.css", page, files, folders)?.id).toBe("css");
    });
  });

  describe("decoding happens exactly once, over the whole ref", () => {
    it("resolves a percent-encoded space in the file name", () => {
      const page = stamped("html", "index.html");
      const hero = stamped("hero", "images/hero shot.png");

      expect(resolveProjectFileForHtmlRef("images/hero%20shot.png", page, [page, hero])?.id).toBe("hero");
    });

    it("resolves a percent-encoded folder segment", () => {
      const page = stamped("html", "index.html");
      const hero = stamped("hero", "my images/hero.png");

      expect(resolveProjectFileForHtmlRef("my%20images/hero.png", page, [page, hero])?.id).toBe("hero");
    });

    it("keeps a literal percent that is not valid encoding", () => {
      const page = stamped("html", "index.html");
      const chart = stamped("chart", "images/100%.png");

      expect(resolveProjectFileForHtmlRef("images/100%.png", page, [page, chart])?.id).toBe("chart");
    });

    it("does not decode twice — a double-encoded ref names a literally-%20 file", () => {
      const page = stamped("html", "index.html");
      const literal = stamped("literal", "images/hero%20shot.png");
      const decoded = stamped("decoded", "images/hero shot.png");

      expect(resolveProjectFileForHtmlRef("images/hero%2520shot.png", page, [page, literal, decoded])?.id).toBe(
        "literal",
      );
    });

    it("unescapes an HTML-escaped quote wrapper before classifying the scheme", () => {
      const page = stamped("html", "index.html");
      const decoy = stamped("decoy", "https://cdn.example.com/logo.png");

      expect(resolveProjectFileForHtmlRef("&quot;https://cdn.example.com/logo.png&quot;", page, [page, decoy])).toBe(
        null,
      );
    });
  });

  describe("the bad day: refs that must not resolve", () => {
    it("rejects external, protocol-relative, root-absolute, fragment and data refs", () => {
      const page = stamped("html", "index.html");
      const css = stamped("css", "styles.css");
      const files = [page, css];

      expect(resolveProjectFileForHtmlRef("https://example.com/styles.css", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("//cdn.example.com/styles.css", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("/styles.css", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("#section", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("data:image/png;base64,AAAA", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("mailto:hi@example.com", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef("", page, files)).toBe(null);
      expect(resolveProjectFileForHtmlRef(null, page, files)).toBe(null);
    });

    it("rejects a ref that escapes the project root", () => {
      const page = stamped("html", "index.html");
      const secret = stamped("secret", "secret.png");

      expect(resolveProjectFileForHtmlRef("../secret.png", page, [page, secret])).toBe(null);
    });

    it("treats percent-encoded separators as real separators, and still rejects an escape", () => {
      // Decoding once over the whole ref is what makes `%2F` a separator at
      // all. Inside the root that is ordinary path arithmetic; past the root
      // the base guard has to fire on the decoded form.
      const page = stamped("html", "slides/slide-01.html");
      const secret = stamped("secret", "secret.png");
      const files = [page, secret];

      expect(resolveProjectFileForHtmlRef("images%2F..%2F..%2Fsecret.png", page, files)?.id).toBe("secret");
      expect(resolveProjectFileForHtmlRef("..%2F..%2Fsecret.png", page, files)).toBe(null);
    });

    it("rejects an encoded leading separator that would become root-absolute", () => {
      const page = stamped("html", "index.html");
      const css = stamped("css", "styles.css");

      expect(resolveProjectFileForHtmlRef("%2Fstyles.css", page, [page, css])).toBe(null);
    });

    it("never resolves the page to itself", () => {
      const page = stamped("html", "index.html");

      expect(resolveProjectFileForHtmlRef("index.html", page, [page])).toBe(null);
    });

    it("rejects a ref to another HTML page — pages ship under their own slug", () => {
      const page = stamped("html", "index.html");
      const other = stamped("other", "pricing.html");

      expect(resolveProjectFileForHtmlRef("pricing.html", page, [page, other])).toBe(null);
    });

    it("skips files with no stored bytes and soft-deleted rows", () => {
      const page = stamped("html", "index.html");
      const noBytes = stamped("no-bytes", "images/logo.png", { storagePath: null });
      const deleted = stamped("deleted", "images/logo.png", { deletedAt: "2026-04-26T00:00:00.000Z" });

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, noBytes, deleted])).toBe(null);
    });

    it("returns null when two distinct files claim the same path", () => {
      const page = stamped("html", "index.html");
      const first = stamped("first", "images/logo.png", { storagePath: "storage/a" });
      const second = stamped("second", "images/logo.png", { storagePath: "storage/b" });

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, first, second])).toBe(null);
    });

    it("tolerates an empty or missing file list", () => {
      const page = stamped("html", "index.html");

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [])).toBe(null);
      expect(resolveProjectFileForHtmlRef("images/logo.png", page, undefined)).toBe(null);
    });
  });

  describe("path precedence mirrors resolveProjectFilePathEntry", () => {
    it("prefers the live folder chain over a stale source_path stamp", () => {
      // The user renamed `images` to `pictures`; the stamp still says `images/`.
      const folders = [folder("folder-pictures", "pictures")];
      const page = stamped("html", "index.html");
      const logo = file({
        id: "logo",
        name: "logo.png",
        parentFolderId: "folder-pictures",
        metadata: { sourcePath: "images/logo.png" },
        storagePath: "storage/logo",
      });

      expect(resolveProjectFileForHtmlRef("pictures/logo.png", page, [page, logo], folders)?.id).toBe("logo");
      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, logo], folders)).toBe(null);
    });

    it("walks a nested folder chain", () => {
      const folders = [folder("assets", "assets"), folder("icons", "icons", "assets")];
      const page = stamped("html", "index.html");
      const icon = file({
        id: "icon",
        name: "x.svg",
        parentFolderId: "icons",
        metadata: {},
        storagePath: "storage/icon",
      });

      expect(resolveProjectFileForHtmlRef("assets/icons/x.svg", page, [page, icon], folders)?.id).toBe("icon");
    });

    it("falls back to the stamp when the folder row is not loaded", () => {
      const page = stamped("html", "index.html");
      const logo = file({
        id: "logo",
        name: "logo.png",
        parentFolderId: "folder-missing",
        metadata: { sourcePath: "images/logo.png" },
        storagePath: "storage/logo",
      });

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, logo], [])?.id).toBe("logo");
    });

    it("falls back to a legacy slash-in-name row with no folder and no stamp", () => {
      const page = stamped("html", "index.html");
      const legacy = file({
        id: "legacy",
        name: "images/logo.png",
        parentFolderId: null,
        metadata: {},
        storagePath: "storage/legacy",
      });

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, legacy])?.id).toBe("legacy");
    });

    it("prefers the folder-chain answer over a name-only row claiming the same path", () => {
      const folders = [folder("folder-images", "images")];
      const page = stamped("html", "index.html");
      const live = file({
        id: "live",
        name: "logo.png",
        parentFolderId: "folder-images",
        metadata: {},
        storagePath: "storage/live",
      });
      const legacy = file({
        id: "legacy",
        name: "images/logo.png",
        parentFolderId: null,
        metadata: {},
        storagePath: "storage/legacy",
      });

      expect(resolveProjectFileForHtmlRef("images/logo.png", page, [page, live, legacy], folders)?.id).toBe("live");
    });

    it("resolves the page's own directory through its folder chain too", () => {
      const folders = [folder("folder-slides", "slides")];
      const page = file({
        id: "html",
        name: "slide-01.html",
        parentFolderId: "folder-slides",
        metadata: {},
        storagePath: "storage/page",
      });
      const nested = stamped("nested", "slides/styles.css");

      expect(resolveProjectFileForHtmlRef("styles.css", page, [page, nested], folders)?.id).toBe("nested");
    });
  });
});
