import type { ComponentProps, ReactElement, ReactNode } from "react";
import { Link } from "react-router-dom";
import { TABLET_TOUCH_TOOLBAR } from "@/lib/tablet-touch";
import { TaskHeaderStatus } from "../assigned-task/task-header-status";
import { HostRuntimeMarker } from "../chat/HostRuntimeMarker";
import { EditableBreadcrumbName } from "../project/editable-breadcrumb-name";
import { BreadcrumbLink, cn } from "../ui";
import { ChatTaskBreadcrumb } from "./chat-task-breadcrumb";
export function AgentConversationHeader({
  embedded,
  taskId,
  shownTitle,
  title,
  canEdit,
  onRename,
  renameRequest,
  project,
  status,
  launcher,
  actions,
}: {
  embedded: boolean;
  taskId: string;
  shownTitle: string;
  title: string;
  canEdit: boolean;
  onRename: ComponentProps<typeof EditableBreadcrumbName>["onRename"];
  renameRequest: ComponentProps<typeof EditableBreadcrumbName>["renameRequest"];
  project: ComponentProps<typeof ChatTaskBreadcrumb>["project"];
  status: ComponentProps<typeof TaskHeaderStatus>;
  launcher: ReactNode;
  actions: ReactNode;
}): ReactElement {
  return (
    <header className={HEADER_CLASS}>
      <div className={TITLE_GROUP_CLASS}>
        <ChatTaskBreadcrumb project={project}>
          {embedded ? (
            <BreadcrumbLink asChild className="block max-w-72 truncate">
              <Link to={`/tasks/${taskId}`}>{shownTitle}</Link>
            </BreadcrumbLink>
          ) : (
            <EditableBreadcrumbName
              value={title}
              canEdit={canEdit}
              onRename={onRename}
              {...(renameRequest !== undefined ? { renameRequest } : {})}
              className="block max-w-72 truncate"
              // iOS zooms into a field under 16px; a touch screen's rename field takes the floor.
              inputClassName="max-w-72 not-phone:pointer-coarse:text-base"
            />
          )}
        </ChatTaskBreadcrumb>
        <HostRuntimeMarker taskId={taskId} />
        <AgentChatStatus status={status} />
      </div>
      <div className={cn("flex shrink-0 items-center gap-2", TABLET_TOUCH_TOOLBAR)}>
        {/* A narrow touch header keeps the trail readable: the launcher steps aside and
            its views wait in the chat's menu (`chatViewMenuItems`). */}
        {launcher ? <div className={cn("contents", TOUCH_NARROW_HIDDEN_CLASS)}>{launcher}</div> : null}
        {actions}
      </div>
    </header>
  );
}

/**
 * What a touch header narrower than 36rem — the chat beside a view on a landscape iPad,
 * where 40px actions would leave its name no room — sets aside. Pairs with
 * `TOUCH_NARROW_LABEL_CLASS` in `ChatHeaderActions`.
 */
const TOUCH_NARROW_HIDDEN_CLASS = "not-phone:pointer-coarse:@max-xl/chat-header:hidden";

/**
 * Under a finger the header measures itself: its 40px actions leave the trail less room, so the
 * breadcrumb lead steps aside there.
 */
const HEADER_CLASS =
  "relative flex min-h-14 shrink-0 items-center justify-between gap-3 px-4 py-2 not-phone:pointer-coarse:@container/chat-header";
const TITLE_GROUP_CLASS = "flex min-w-0 flex-1 items-center gap-3";

/** The session's state beside a chat's name. The task's own status is a row of the chat's More menu, not a chip. */
export function AgentChatStatus({
  compact = false,
  status,
}: {
  compact?: boolean;
  status: ComponentProps<typeof TaskHeaderStatus>;
}): ReactElement {
  return <TaskHeaderStatus {...status} compact={compact} />;
}
