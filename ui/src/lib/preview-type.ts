export type PreviewType = "html" | "image" | "video" | "pdf" | "markdown" | "json" | "code" | "none";

export function previewTypeForPath(path: string | null): PreviewType {
  if (!path) return "none";
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (/\.(png|jpe?g|webp|gif|svg|avif|ico)$/.test(lower)) return "image";
  if (/\.(mp4|webm|mov|avi|m4v)$/.test(lower)) return "video";
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".json") || lower.endsWith(".jsonl")) return "json";
  if (/\.(tsx?|jsx?|py|go|rs|rb|php|java|c|cpp|cs|sh|sql|css|scss|yaml|yml|toml|ini|env|xml|txt|csv)$/.test(lower))
    return "code";
  return "none";
}
