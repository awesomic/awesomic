import { cva } from "class-variance-authority";
import type { ReactElement, ReactNode } from "react";
import { Link } from "react-router-dom";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbSeparator, cn } from "@/components/ui";
import type { ChatProjectCrumb } from "@/lib/chat-project-crumb";

/**
 * The desktop task header's one-line trail, "Projects › Project › Task", shared by the Agent and
 * Talent chats. The task slot is the caller's: the Agent chat renames in place, the Talent chat
 * shows a read-only title. A chat outside any project reads "Projects › Task".
 * `narrowLead` drops the "Projects › Project" lead while the enclosing `@container/chat-header`
 * is narrower than 42rem, so the task name keeps the room. Under a finger the bare "Projects ›"
 * steps aside below 56rem — the header's actions are touch-sized there — the project's name
 * below 36rem, and every crumb is a 40px-tall tap, its text still on the row's centre line.
 */
export function ChatTaskBreadcrumb({
  project,
  narrowLead = false,
  children,
}: {
  project: ChatProjectCrumb;
  narrowLead?: boolean;
  children: ReactNode;
}): ReactElement {
  const item = leadItemVariants({ narrowLead });
  const separator = leadSeparatorVariants({ narrowLead });
  return (
    <Breadcrumb className="min-w-0 not-phone:pointer-coarse:[&_a]:leading-10">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className={cn(item, TOUCH_NARROW_LEAD_CLASS)}>
          <BreadcrumbLink asChild>
            <Link to="/projects">Projects</Link>
          </BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator className={cn(separator, TOUCH_NARROW_LEAD_CLASS)} />
        {project.kind === "none" ? null : (
          <>
            <BreadcrumbItem className={cn(leadItemVariants({ narrowLead, shrink: true }), TOUCH_NARROW_PROJECT_CLASS)}>
              {project.kind === "project" ? (
                <BreadcrumbLink asChild className="block max-w-40 truncate">
                  <Link to={`/projects/${project.id}`}>{project.name}</Link>
                </BreadcrumbLink>
              ) : (
                <span className="block max-w-40 truncate text-muted-foreground">
                  {project.kind === "unavailable" ? "Project unavailable" : "Loading…"}
                </span>
              )}
            </BreadcrumbItem>
            <BreadcrumbSeparator className={cn(separator, TOUCH_NARROW_PROJECT_CLASS)} />
          </>
        )}
        <BreadcrumbItem className="min-w-0 shrink">{children}</BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
}

/** The bare "Projects ›" a touch header drops first; the project's own name stays. */
const TOUCH_NARROW_LEAD_CLASS = "not-phone:pointer-coarse:@max-4xl/chat-header:hidden";
/** Below 36rem (the chat beside a view on a landscape iPad) the chat's name has the row to itself. */
const TOUCH_NARROW_PROJECT_CLASS = "not-phone:pointer-coarse:@max-xl/chat-header:hidden";

const leadItemVariants = cva("", {
  variants: {
    narrowLead: { true: "hidden @2xl/chat-header:inline-flex", false: "" },
    shrink: { true: "min-w-0 shrink", false: "shrink-0" },
  },
  defaultVariants: { shrink: false },
});

const leadSeparatorVariants = cva("shrink-0", {
  variants: { narrowLead: { true: "hidden @2xl/chat-header:list-item", false: "" } },
});
