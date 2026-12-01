import type { CodeFolderFileCategory } from "@/shared/types/code-folder-design-tokens.ts";

const BINARY_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
  ".lock",
]);

export function classifyFile(path: string): CodeFolderFileCategory {
  const lower = path.toLowerCase();
  const originalSegments = path.split("/");
  const originalBase = originalSegments[originalSegments.length - 1] ?? "";
  const segments = lower.split("/");
  const base = segments[segments.length - 1] ?? "";

  if (base.startsWith("readme.")) return "spec";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "spec";
  if (lower.endsWith(".txt") || lower.endsWith(".rtf")) return "spec";
  if (lower.endsWith(".pdf") || lower.endsWith(".docx") || lower.endsWith(".pptx")) return "spec";

  if (
    base === "package.json" ||
    base === "tsconfig.json" ||
    (base.startsWith("tsconfig.") && base.endsWith(".json")) ||
    base.startsWith("vite.config.") ||
    base.startsWith("tailwind.config.") ||
    base.startsWith("postcss.config.") ||
    base.startsWith("rollup.config.") ||
    base.startsWith("webpack.config.") ||
    base.startsWith("next.config.") ||
    base.startsWith("astro.config.") ||
    base === ".eslintrc.json" ||
    base === ".eslintrc.js" ||
    base === "eslint.config.js" ||
    base === "pyproject.toml" ||
    base === "cargo.toml" ||
    base === "go.mod" ||
    base === "gemfile"
  ) {
    return "config";
  }

  if (lower.endsWith(".css") || lower.endsWith(".scss") || lower.endsWith(".sass") || lower.endsWith(".less")) {
    return "styling";
  }

  if (base === "index.html" || base === "index.htm") return "entry";
  if (/^(index|main|app)\.(tsx?|jsx?|mjs|cjs)$/.test(base)) return "entry";

  if (/^(store|state)\.(tsx?|jsx?)$/.test(base)) return "state";
  if (/[._](store|slice|reducer)\.(tsx?|jsx?)$/.test(base)) return "state";
  if (/^use[A-Z][\w-]*\.(tsx?|jsx?)$/.test(originalBase)) return "state";

  if (lower.endsWith(".tsx") || lower.endsWith(".jsx") || lower.endsWith(".vue") || lower.endsWith(".svelte")) {
    return "component";
  }

  if (lower.endsWith(".ts") || lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "source";
  }

  return "other";
}

export function isBinaryByExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of BINARY_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}
