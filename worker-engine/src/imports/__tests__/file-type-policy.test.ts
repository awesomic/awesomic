/**
 * file-type-policy unit tests.
 *
 * Pins the strict allowlist contract: documents / code / images are
 * accepted, everything else is rejected with a typed reason. New review
 * round (2026-05-06) — closes the "no extension validation on upload"
 * gap that let executables and archives sit on disk waiting for an agent
 * to refuse them.
 */

import { describe, expect, test } from "bun:test";
import {
  allowedExtensions,
  classifyFileForUpload,
  describeRejectReason,
  extensionOf,
  FILE_INPUT_ACCEPT_ATTR,
  SUPPORTED_FORMATS_HINT,
} from "../file-type-policy.ts";

describe("extensionOf", () => {
  test("returns lowercased extension with leading dot", () => {
    expect(extensionOf("brief.PDF")).toBe(".pdf");
    expect(extensionOf("App.tsx")).toBe(".tsx");
    expect(extensionOf("style.css")).toBe(".css");
  });

  test("returns empty string for hidden files (.gitignore) and no-extension files", () => {
    expect(extensionOf(".gitignore")).toBe("");
    expect(extensionOf("Dockerfile")).toBe("");
    expect(extensionOf("LICENSE")).toBe("");
  });

  test("strips path components and uses the last segment only", () => {
    expect(extensionOf("src/App.tsx")).toBe(".tsx");
    expect(extensionOf("docs/notes.md")).toBe(".md");
  });

  test("uses the last dot for compound extensions", () => {
    // .tar.gz → ".gz". Caller is responsible for treating compound archives
    // distinctly if needed; the explicit-reject map covers both .gz and .tgz.
    expect(extensionOf("archive.tar.gz")).toBe(".gz");
  });
});

describe("classifyFileForUpload — accepted families", () => {
  test("PDF / DOCX / PPTX → document", () => {
    expect(classifyFileForUpload("brief.pdf")).toEqual({ ok: true, family: "document", ext: ".pdf" });
    expect(classifyFileForUpload("notes.docx")).toEqual({ ok: true, family: "document", ext: ".docx" });
    expect(classifyFileForUpload("deck.pptx")).toEqual({ ok: true, family: "document", ext: ".pptx" });
  });

  test("MD / MDX / TXT / RTF → document", () => {
    expect(classifyFileForUpload("README.md").ok).toBe(true);
    expect(classifyFileForUpload("blog.mdx").ok).toBe(true);
    expect(classifyFileForUpload("notes.txt").ok).toBe(true);
    expect(classifyFileForUpload("file.rtf").ok).toBe(true);
  });

  test("source code → code family", () => {
    for (const f of ["App.tsx", "main.ts", "index.js", "build.cjs", "bundle.mjs", "page.jsx"]) {
      expect(classifyFileForUpload(f)).toEqual({
        ok: true,
        family: "code",
        ext: extensionOf(f),
      });
    }
  });

  test("markup / styling / data → code family", () => {
    for (const f of ["page.html", "style.css", "theme.scss", "data.json", "config.yaml", "tsconfig.toml"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.family).toBe("code");
    }
  });

  test("framework files (Vue/Svelte/Astro) → code family", () => {
    expect(classifyFileForUpload("Page.vue")).toEqual({ ok: true, family: "code", ext: ".vue" });
    expect(classifyFileForUpload("Page.svelte")).toEqual({ ok: true, family: "code", ext: ".svelte" });
    expect(classifyFileForUpload("Page.astro")).toEqual({ ok: true, family: "code", ext: ".astro" });
  });

  test("images → image family", () => {
    for (const f of ["hero.png", "logo.svg", "photo.jpg", "photo.JPEG", "frame.gif", "banner.webp"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.family).toBe("image");
    }
  });
});

describe("classifyFileForUpload — explicit rejects", () => {
  test("executables → dangerous", () => {
    for (const f of ["malware.exe", "run.bat", "install.sh", "Setup.app", "package.dmg", "lib.dll"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("dangerous");
    }
  });

  test("archives → archive (asks user to unzip)", () => {
    for (const f of ["data.zip", "src.tar.gz", "bundle.tgz", "old.7z", "release.rar"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("archive");
    }
  });

  test("audio/video → media", () => {
    for (const f of ["song.mp3", "clip.mp4", "voice.wav", "loop.webm", "movie.mov"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("media");
    }
  });

  test("fonts → font", () => {
    for (const f of ["body.woff2", "display.woff", "heading.ttf", "logo.otf"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("font");
    }
  });

  test("legacy Office binary formats → office_legacy", () => {
    expect(classifyFileForUpload("legacy.doc")).toEqual({
      ok: false,
      reason: "office_legacy",
      ext: ".doc",
    });
    expect(classifyFileForUpload("legacy.ppt")).toEqual({
      ok: false,
      reason: "office_legacy",
      ext: ".ppt",
    });
  });

  test("spreadsheets → spreadsheet", () => {
    for (const f of ["budget.xls", "report.xlsx", "data.csv", "model.numbers"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("spreadsheet");
    }
  });
});

describe("classifyFileForUpload — fallthrough", () => {
  test("unknown extensions → unsupported", () => {
    for (const f of ["data.xyz", "thing.bin", "weird.foo123"]) {
      const result = classifyFileForUpload(f);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("unsupported");
    }
  });

  test("no-extension and hidden files → unsupported", () => {
    expect(classifyFileForUpload("README")).toEqual({ ok: false, reason: "unsupported", ext: "" });
    expect(classifyFileForUpload("Dockerfile")).toEqual({ ok: false, reason: "unsupported", ext: "" });
    expect(classifyFileForUpload(".gitignore")).toEqual({ ok: false, reason: "unsupported", ext: "" });
  });
});

describe("describeRejectReason", () => {
  test("includes the rejected extension in the message", () => {
    expect(describeRejectReason("dangerous", ".exe")).toContain(".exe");
    expect(describeRejectReason("archive", ".zip")).toContain(".zip");
    expect(describeRejectReason("media", ".mp4")).toContain(".mp4");
  });

  test("uses '(no extension)' fallback when ext is empty", () => {
    expect(describeRejectReason("unsupported", "")).toContain("(no extension)");
  });

  test("each reason has a distinct user-facing string", () => {
    const reasons = ["dangerous", "archive", "media", "font", "office_legacy", "spreadsheet", "unsupported"] as const;
    const messages = reasons.map((r) => describeRejectReason(r, ".foo"));
    expect(new Set(messages).size).toBe(reasons.length);
  });
});

describe("constants", () => {
  test("allowedExtensions covers the documented categories", () => {
    const exts = allowedExtensions();
    // documents
    expect(exts).toContain(".pdf");
    expect(exts).toContain(".docx");
    expect(exts).toContain(".pptx");
    expect(exts).toContain(".md");
    // code
    expect(exts).toContain(".ts");
    expect(exts).toContain(".css");
    expect(exts).toContain(".json");
    // images
    expect(exts).toContain(".png");
    expect(exts).toContain(".svg");
  });

  test("FILE_INPUT_ACCEPT_ATTR is a comma-separated extension list", () => {
    const parts = FILE_INPUT_ACCEPT_ATTR.split(",");
    for (const p of parts) {
      expect(p.startsWith(".")).toBe(true);
      expect(p.toLowerCase()).toBe(p);
    }
  });

  test("SUPPORTED_FORMATS_HINT mentions both supported and not-accepted families", () => {
    expect(SUPPORTED_FORMATS_HINT).toContain("PDF");
    expect(SUPPORTED_FORMATS_HINT).toContain("Not accepted");
    expect(SUPPORTED_FORMATS_HINT).toContain("executables");
  });
});
