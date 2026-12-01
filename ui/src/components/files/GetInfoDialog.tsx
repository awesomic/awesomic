import type { ReactNode } from "react";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui";
import {
  formatProjectFileAddedBy,
  formatProjectFileBytes,
  formatProjectFileDate,
  formatProjectFileKind,
  shortProjectFileId,
} from "../project/project-file-format";

export type GetInfoTarget =
  | { kind: "file"; file: ProjectFile }
  | { kind: "folder"; folder: ProjectFolder; itemCount: number };

interface GetInfoDialogProps {
  target: GetInfoTarget | null;
  folders: ProjectFolder[];
  onClose: () => void;
}

function buildWherePath(folders: ProjectFolder[], parentFolderId: string | null): string {
  if (parentFolderId == null) return "Project root";
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: string[] = [];
  let current = byId.get(parentFolderId) ?? null;
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current.name);
    current = current.parentFolderId ? (byId.get(current.parentFolderId) ?? null) : null;
  }
  return chain.length > 0 ? chain.join(" / ") : "Project root";
}

export function GetInfoDialog({ target, folders, onClose }: GetInfoDialogProps) {
  const name = target ? (target.kind === "file" ? target.file.name : target.folder.name) : "";
  return (
    <Dialog open={target != null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="truncate">{name}</DialogTitle>
          <DialogDescription className="sr-only">Item properties</DialogDescription>
        </DialogHeader>
        {target?.kind === "file" && <FileInfoRows file={target.file} folders={folders} />}
        {target?.kind === "folder" && (
          <FolderInfoRows folder={target.folder} itemCount={target.itemCount} folders={folders} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function FileInfoRows({ file, folders }: { file: ProjectFile; folders: ProjectFolder[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      <InfoRow label="Kind" value={formatProjectFileKind(file)} />
      <InfoRow label="Size" value={formatProjectFileBytes(file.sizeBytes)} />
      <InfoRow label="Where" value={buildWherePath(folders, file.parentFolderId)} />
      <InfoRow label="Created" value={formatProjectFileDate(file.createdAt)} />
      <InfoRow label="Modified" value={formatProjectFileDate(file.updatedAt)} />
      <InfoRow label="Added by" value={formatProjectFileAddedBy(file)} />
      {file.purpose && <InfoRow label="Purpose" value={file.purpose} />}
      {file.kind === "generated_artifact" && (
        <>
          <InfoRow label="Source chat" value={file.sourceTaskTitle ?? file.sourceTaskBrief ?? "—"} />
          {file.sourceRunId && <InfoRow label="Run" value={shortProjectFileId(file.sourceRunId)} />}
        </>
      )}
    </dl>
  );
}

function FolderInfoRows({
  folder,
  itemCount,
  folders,
}: {
  folder: ProjectFolder;
  itemCount: number;
  folders: ProjectFolder[];
}) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      <InfoRow label="Where" value={buildWherePath(folders, folder.parentFolderId)} />
      <InfoRow label="Items" value={`${itemCount} item${itemCount === 1 ? "" : "s"}`} />
      <InfoRow label="Created" value={formatProjectFileDate(folder.createdAt)} />
      <InfoRow label="Modified" value={formatProjectFileDate(folder.updatedAt)} />
    </dl>
  );
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-right text-foreground">{value}</dd>
    </>
  );
}
