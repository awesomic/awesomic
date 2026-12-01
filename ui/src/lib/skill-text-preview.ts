export interface SkillTextFile {
  readonly path: string;
  readonly content: string;
}

export interface SavedSkillMarkdown {
  readonly path: string | null;
  readonly text: string | null;
  readonly error: string | null;
}

const SKILL_MARKDOWN_PATH = "SKILL.md";
export const MISSING_SAVED_SKILL_MARKDOWN = "This saved skill has no SKILL.md.";

export function selectSavedSkillMarkdown(
  files: readonly SkillTextFile[],
  entrypoint: string | null,
): SavedSkillMarkdown {
  const skillMarkdown = files.find((file) => file.path === SKILL_MARKDOWN_PATH);
  if (skillMarkdown && skillMarkdown.content.trim().length > 0) {
    return { path: SKILL_MARKDOWN_PATH, text: skillMarkdown.content, error: null };
  }
  if (entrypoint === SKILL_MARKDOWN_PATH) {
    const matched = files.find((file) => file.path === entrypoint);
    if (matched && matched.content.trim().length > 0) {
      return { path: matched.path, text: matched.content, error: null };
    }
  }
  return { path: null, text: null, error: MISSING_SAVED_SKILL_MARKDOWN };
}
