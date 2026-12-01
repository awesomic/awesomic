const AWESOMIC_PROJECT_PATTERN = /^https?:\/\/[^/]+\/(tasks|showcase)\/[a-f0-9-]+|\/share\/agent\/[^/]+\/preview/;

function isSharePreviewUrl(raw: string): boolean {
  try {
    return /^\/share\/agent\/[^/]+\/preview\/?$/.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

export function isAwesomicProjectLink(raw: string): boolean {
  return AWESOMIC_PROJECT_PATTERN.test(raw.trim());
}

export function normalizeProjectLink(raw: string): string {
  const trimmed = raw.trim();
  if (isSharePreviewUrl(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.searchParams.has("preview")) url.searchParams.set("preview", "1");
    return url.toString();
  } catch {
    return trimmed;
  }
}

export function parseTagInput(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}
