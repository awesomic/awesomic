import type { ReactElement } from "react";
import type { FilesBreadcrumb } from "@/components/project/generated-file-tree";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui";

/** Files-mode trail in the panel header: "Files › folder › …", every step but the last clickable. */
export function FilesPanelTitle({
  crumbs,
  onOpenRoot,
  onOpenCrumb,
}: {
  crumbs: readonly FilesBreadcrumb[];
  onOpenRoot: () => void;
  onOpenCrumb: (crumb: FilesBreadcrumb) => void;
}): ReactElement {
  return (
    <Breadcrumb>
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="shrink-0">
          <BreadcrumbLink asChild>
            <button type="button" onClick={onOpenRoot}>
              Files
            </button>
          </BreadcrumbLink>
        </BreadcrumbItem>
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1;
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
                  <BreadcrumbLink asChild className="block max-w-40 truncate">
                    <button type="button" onClick={() => onOpenCrumb(crumb)}>
                      {crumb.label}
                    </button>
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

/** Skills-mode trail: "Skills › <skill name>", matching the chat's breadcrumb; "Skills" returns to the list. */
export function SkillsPanelTitle({ skillName, onBack }: { skillName: string; onBack: () => void }): ReactElement {
  return (
    <Breadcrumb>
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="shrink-0">
          <BreadcrumbLink asChild>
            <button type="button" onClick={onBack}>
              Skills
            </button>
          </BreadcrumbLink>
        </BreadcrumbItem>
        <div className="flex min-w-0 shrink items-center gap-1.5">
          <BreadcrumbSeparator className="shrink-0" />
          <BreadcrumbItem className="min-w-0 shrink">
            <BreadcrumbPage className="block max-w-48 truncate">{skillName}</BreadcrumbPage>
          </BreadcrumbItem>
        </div>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
