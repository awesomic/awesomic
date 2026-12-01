import type { ReactElement } from "react";
import { Link } from "react-router-dom";
import { EditableBreadcrumbName } from "@/components/project/editable-breadcrumb-name";
import type { FilesBreadcrumb } from "@/components/project/generated-file-tree";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui";
import type { ProjectViewMode } from "@/lib/project-view-mode";

/** The view's name in the trail; Chats is the project's own page, so it adds no crumb. */
const VIEW_CRUMB_LABEL: Record<Exclude<ProjectViewMode, "chats">, string> = {
  files: "Files",
  server: "Server",
  settings: "Settings",
  skills: "Skills",
};

interface ProjectBreadcrumbProps {
  projectId: string;
  /** Null while the project loads. */
  projectName: string | null;
  canRename: boolean;
  mode: ProjectViewMode;
  /** The folders under the Files crumb, root first excluded. */
  folderCrumbs: readonly FilesBreadcrumb[];
  /** Rename asked for from the header menu; each change starts one edit. */
  renameRequest: number;
  onRename: (next: string) => void;
  onOpenFilesRoot: () => void;
  onOpenFolder: (location: FilesBreadcrumb["location"]) => void;
}

/**
 * `Projects › Name › View › folders…` on the desktop project header. The views moved off the right
 * rail into the header's More menu, so the trail is how a person sees which one is open; the name
 * leads back to Chats.
 */
export function ProjectBreadcrumb({
  projectId,
  projectName,
  canRename,
  mode,
  folderCrumbs,
  renameRequest,
  onRename,
  onOpenFilesRoot,
  onOpenFolder,
}: ProjectBreadcrumbProps): ReactElement {
  const viewLabel = mode === "chats" ? null : VIEW_CRUMB_LABEL[mode];
  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="shrink-0">
          <BreadcrumbLink asChild>
            <Link to="/projects">Projects</Link>
          </BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator className="shrink-0" />
        <BreadcrumbItem className="min-w-0 shrink">
          {projectName !== null ? (
            <EditableBreadcrumbName
              value={projectName}
              canEdit={canRename}
              onRename={onRename}
              renameRequest={renameRequest}
              {...(viewLabel ? { href: `/projects/${projectId}` } : {})}
              className="block max-w-72 truncate"
              // iOS zooms into a field under 16px; a touch screen's rename field takes the floor.
              inputClassName="max-w-72 not-phone:pointer-coarse:text-base"
            />
          ) : (
            <BreadcrumbPage className="block max-w-72 truncate">Loading project…</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {viewLabel ? (
          <div className="flex min-w-0 shrink items-center gap-1.5">
            <BreadcrumbSeparator className="shrink-0" />
            <BreadcrumbItem className="min-w-0 shrink">
              {folderCrumbs.length > 0 ? (
                <BreadcrumbLink asChild>
                  <Link
                    to={`/projects/${projectId}/files`}
                    className="block max-w-40 truncate"
                    onClick={onOpenFilesRoot}
                  >
                    {viewLabel}
                  </Link>
                </BreadcrumbLink>
              ) : (
                <BreadcrumbPage className="block max-w-40 truncate">{viewLabel}</BreadcrumbPage>
              )}
            </BreadcrumbItem>
          </div>
        ) : null}
        {folderCrumbs.map((crumb, index) => {
          const isLast = index === folderCrumbs.length - 1;
          return (
            <div
              key={`${crumb.kind}:${crumb.location.realFolderId ?? "root"}:${crumb.location.virtualPath.join("/")}`}
              className="flex min-w-0 shrink items-center gap-1.5"
            >
              <BreadcrumbSeparator className="shrink-0" />
              <BreadcrumbItem className="min-w-0 shrink">
                {isLast ? (
                  <BreadcrumbPage className="block max-w-48 truncate">{crumb.label}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink asChild>
                    <Link
                      to={`/projects/${projectId}/files`}
                      className="block max-w-40 truncate"
                      onClick={() => onOpenFolder(crumb.location)}
                    >
                      {crumb.label}
                    </Link>
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </div>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
