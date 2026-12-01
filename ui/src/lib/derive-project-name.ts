/**
 * Derive a reasonable default project name from the first dropped file.
 * Strips extension, collapses `_`/`-` to spaces, capitalises the first
 * visible letter. Falls back to "Untitled project" when the name boils
 * down to nothing (hidden files, whitespace-only, empty list).
 */
export function deriveProjectName(files: ReadonlyArray<{ name: string }>): string {
  const first = files[0];
  if (!first) return "Untitled project";
  const base = first.name
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  if (!base) return "Untitled project";
  return base.charAt(0).toUpperCase() + base.slice(1);
}
