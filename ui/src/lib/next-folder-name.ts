/**
 * The name a new, unnamed folder gets: the first "Folder N" no sibling holds.
 *
 * The server keeps one live name per folder, compared ignoring case
 * (`idx_project_folders_unique_name`), so the match here ignores case too.
 * Counting siblings is not enough: with "Folder 1" deleted and "Folder 2" kept,
 * one sibling means "Folder 2" again, and every click on New folder failed.
 */
export function nextFolderName(siblingNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const name of siblingNames) taken.add(name.toLowerCase());
  for (let n = 1; ; n++) {
    const candidate = `Folder ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
