export const INTERNAL_WORKSPACE_ROOT = ".studio";
export const INTERNAL_WORKSPACE_REFS_ROOT = `${INTERNAL_WORKSPACE_ROOT}/refs`;

export const PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET = `${INTERNAL_WORKSPACE_REFS_ROOT}/project-files`;
export const PROJECT_FILE_GENERATED_ARTIFACTS_WORKSPACE_BUCKET = `${INTERNAL_WORKSPACE_REFS_ROOT}/generated-artifacts`;
export const PROJECT_FILE_REFERENCES_WORKSPACE_BUCKET = `${INTERNAL_WORKSPACE_REFS_ROOT}/references`;
export const PROJECT_IMPORTS_WORKSPACE_BUCKET = `${INTERNAL_WORKSPACE_REFS_ROOT}/imports`;
export const PROJECT_FONT_REFERENCES_WORKSPACE_BUCKET = `${INTERNAL_WORKSPACE_REFS_ROOT}/fonts`;

const LEGACY_PROJECT_FILE_PREFIXES = [
  "references/project-files/",
  "references/generated-artifacts/",
  "references/references/",
  "references/fonts/",
] as const;

export function internalWorkspaceSeedPath(relativePath: string): string {
  return `${INTERNAL_WORKSPACE_REFS_ROOT}/${relativePath.replace(/^\/+/, "")}`;
}

export function isInternalWorkspaceSeedPath(path: string): boolean {
  if (!path.startsWith(`${INTERNAL_WORKSPACE_REFS_ROOT}/`)) return false;
  const remainder = path.slice(INTERNAL_WORKSPACE_REFS_ROOT.length + 1);
  return (
    remainder.length > 0 &&
    !remainder.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("."))
  );
}

export function legacyOwnedWorkspaceSeedPath(path: string, source: string): string | null {
  if (source.startsWith("project_files:")) {
    const prefix = LEGACY_PROJECT_FILE_PREFIXES.find((candidate) => path.startsWith(candidate));
    return prefix ? internalWorkspaceSeedPath(path.slice("references/".length)) : null;
  }
  if (source.startsWith("imports:") && path.startsWith("imports/")) {
    return internalWorkspaceSeedPath(path);
  }
  return null;
}
