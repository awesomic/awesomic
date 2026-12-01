export interface ProjectFilesMutationReadinessInput {
  projectId: string;
  filesSettledProjectId: string | null;
  filesLoading: boolean;
  filesError: string | null;
  foldersSettled: boolean;
  foldersLoading: boolean;
  foldersError: string | null;
}

export function areProjectFileMutationsReady({
  projectId,
  filesSettledProjectId,
  filesLoading,
  filesError,
  foldersSettled,
  foldersLoading,
  foldersError,
}: ProjectFilesMutationReadinessInput): boolean {
  return (
    filesSettledProjectId === projectId &&
    !filesLoading &&
    filesError === null &&
    foldersSettled &&
    !foldersLoading &&
    foldersError === null
  );
}

export interface ProjectCanvasReadinessInput {
  catalogReady: boolean;
  fileCount: number;
  folderCount: number;
  canEdit: boolean;
}

export interface ProjectCanvasReadiness {
  showContent: boolean;
  showEmpty: boolean;
  canWrite: boolean;
}

export function resolveProjectCanvasReadiness({
  catalogReady,
  fileCount,
  folderCount,
  canEdit,
}: ProjectCanvasReadinessInput): ProjectCanvasReadiness {
  return {
    showContent: catalogReady || fileCount > 0 || folderCount > 0,
    showEmpty: catalogReady && fileCount === 0 && folderCount === 0,
    canWrite: catalogReady && canEdit,
  };
}
