import { describe, expect, test } from "bun:test";
import { classifyFile, isBinaryByExtension } from "../file-classify.ts";

describe("classifyFile", () => {
  test("classifies spec and config files", () => {
    expect(classifyFile("README.md")).toBe("spec");
    expect(classifyFile("docs/intro.mdx")).toBe("spec");
    expect(classifyFile("research-brief.txt")).toBe("spec");
    expect(classifyFile("manifesto.rtf")).toBe("spec");
    expect(classifyFile("source.pdf")).toBe("spec");
    expect(classifyFile("package.json")).toBe("config");
    expect(classifyFile("tsconfig.app.json")).toBe("config");
    expect(classifyFile("vite.config.ts")).toBe("config");
    expect(classifyFile("pyproject.toml")).toBe("config");
    expect(classifyFile("Cargo.toml")).toBe("config");
  });

  test("classifies source roles before generic source fallback", () => {
    expect(classifyFile("src/index.css")).toBe("styling");
    expect(classifyFile("src/main.tsx")).toBe("entry");
    expect(classifyFile("src/App.jsx")).toBe("entry");
    expect(classifyFile("src/task.store.ts")).toBe("state");
    expect(classifyFile("src/auth.slice.ts")).toBe("state");
    expect(classifyFile("src/cart.reducer.ts")).toBe("state");
    expect(classifyFile("src/hooks/useAuth.tsx")).toBe("state");
    expect(classifyFile("src/TaskColumn.tsx")).toBe("component");
    expect(classifyFile("src/Hero.vue")).toBe("component");
    expect(classifyFile("src/categories.ts")).toBe("source");
    expect(classifyFile("data.csv")).toBe("other");
  });
});

describe("isBinaryByExtension", () => {
  test("skips unreadable binary and oversized-noise extensions", () => {
    expect(isBinaryByExtension("logo.png")).toBe(true);
    expect(isBinaryByExtension("hero.JPG")).toBe(true);
    expect(isBinaryByExtension("font.woff2")).toBe(true);
    expect(isBinaryByExtension("music.mp3")).toBe(true);
    expect(isBinaryByExtension("dist.zip")).toBe(true);
    expect(isBinaryByExtension("bun.lock")).toBe(true);
  });

  test("keeps parseable docs and source files readable", () => {
    expect(isBinaryByExtension("deck.pptx")).toBe(false);
    expect(isBinaryByExtension("brief.docx")).toBe(false);
    expect(isBinaryByExtension("App.tsx")).toBe(false);
    expect(isBinaryByExtension("README.md")).toBe(false);
  });
});
