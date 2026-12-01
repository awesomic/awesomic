import { cva } from "class-variance-authority";
import { ChevronDown, Link2, MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { WorkItem } from "@/api/chat-v1-types";
import { type WorkItemDetail, workItemsApi } from "@/api/work-items";
import { AssigneePicker } from "@/components/project/assignee-picker/AssigneePicker";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from "@/components/ui";
import { isPersonHeldTask } from "@/lib/human-archive";
import { TaskDescription } from "./TaskDescription";
import { TaskLinks } from "./TaskLinks";
import { useTaskAssignee } from "./use-task-assignee";
import { useTaskHeader } from "./use-task-header";

export const TASK_STAGE_LABELS = {
  todo: "To do",
  in_progress: "In progress",
  needs_review: "Needs review",
  blocked: "Blocked",
  on_hold: "On hold",
  done: "Done",
};
export const STAGES: WorkItem["stage"][] = ["todo", "in_progress", "needs_review", "blocked", "on_hold", "done"];
type TaskState = ReturnType<typeof useTaskHeader> & { detail: WorkItemDetail };

/** The stage's colour as a dot (task chip, status pill). */
export const taskStageDotVariants = cva("size-1.5 shrink-0 rounded-full", {
  variants: {
    stage: {
      todo: "bg-muted-foreground",
      in_progress: "bg-running",
      needs_review: "bg-warning",
      blocked: "bg-destructive",
      on_hold: "bg-muted-foreground",
      done: "bg-success",
    } satisfies Record<WorkItem["stage"], string>,
    /** A slow pulse for the card's live status; the header chip stays still. */
    live: { true: "motion-safe:animate-pulse", false: "" },
  },
});

/**
 * Who acts next on a Talent brief the Marketplace does not have yet: the customer (answer, approve,
 * resend), the brief agent or the send (working), or nobody right now (waiting).
 */
export type UnsentBriefTone = "needs_you" | "working" | "waiting";

/** What the task chip and editor show for an unsent brief: the brief's own status, in its own words (#5104). */
export type UnsentBriefStatus = { label: string; tone: UnsentBriefTone };

/**
 * An unsent Talent brief's tone, drawn in the stage colour that means the same thing: the
 * customer's turn reads like Needs review, work under way like In progress, waiting stays grey.
 */
export const UNSENT_BRIEF_DOT_STAGE = {
  needs_you: "needs_review",
  working: "in_progress",
  waiting: "todo",
} as const satisfies Record<UnsentBriefTone, WorkItem["stage"]>;

const stagePillVariants = cva("inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium", {
  variants: {
    stage: {
      todo: "bg-muted text-muted-foreground hover:bg-muted! aria-expanded:bg-muted! aria-expanded:text-muted-foreground!",
      in_progress:
        "bg-running/10 text-running hover:bg-running/15! hover:text-running! aria-expanded:bg-running/15! aria-expanded:text-running!",
      needs_review:
        "bg-warning/10 text-warning hover:bg-warning/15! hover:text-warning! aria-expanded:bg-warning/15! aria-expanded:text-warning!",
      blocked:
        "bg-destructive/10 text-destructive hover:bg-destructive/15! hover:text-destructive! aria-expanded:bg-destructive/15! aria-expanded:text-destructive!",
      on_hold:
        "bg-muted text-muted-foreground hover:bg-muted! aria-expanded:bg-muted! aria-expanded:text-muted-foreground!",
      done: "bg-success/10 text-success hover:bg-success/15! hover:text-success! aria-expanded:bg-success/15! aria-expanded:text-success!",
    } satisfies Record<WorkItem["stage"], string>,
  },
});

/** Status, assignee and linked chats as one row of pills; each opens its own picker. */
function TaskMetaRow({
  state,
  currentChatId,
  briefStatus,
}: {
  state: TaskState;
  currentChatId?: string;
  briefStatus?: UnsentBriefStatus | null;
}) {
  const item = state.detail.workItem;
  const assignee = useTaskAssignee(state);
  const disabled = !state.canEdit || state.busy;
  const briefDot = briefStatus ? UNSENT_BRIEF_DOT_STAGE[briefStatus.tone] : null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {/* An unsent brief has no stage to move yet: it shows the brief's own status, read-only (#5104). */}
      {briefStatus && briefDot ? (
        <span className={stagePillVariants({ stage: briefDot })}>
          <span aria-hidden className={taskStageDotVariants({ stage: briefDot })} />
          <span className="sr-only">Brief status: </span>
          {briefStatus.label}
        </span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label="Task stage"
              className={stagePillVariants({ stage: item.stage })}
            >
              <span
                aria-hidden
                className={taskStageDotVariants({ stage: item.stage, live: item.stage === "in_progress" })}
              />
              {TASK_STAGE_LABELS[item.stage]}
              <ChevronDown className="size-3 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {STAGES.map((s) => (
              <DropdownMenuItem key={s} onSelect={() => s !== item.stage && void state.patch({ stage: s })}>
                <span aria-hidden className={taskStageDotVariants({ stage: s })} />
                {TASK_STAGE_LABELS[s]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <AssigneePicker
        appearance="pill"
        projectId={item.projectId}
        value={assignee.value}
        disabled={disabled}
        onChange={assignee.onChange}
      />
      <TaskLinks
        detail={state.detail}
        canEdit={state.canEdit}
        reload={state.reload}
        {...(currentChatId ? { currentChatId } : {})}
      />
    </div>
  );
}

/** The task's name; whoever can edit renames it in place (Enter or leaving saves, Esc cancels). */
function TaskTitle({ state }: { state: TaskState }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const item = state.detail.workItem;
  const save = () => {
    const next = draft.trim();
    if (!next || next === item.title) return setEditing(false);
    void state.patch({ title: next }).then((saved) => {
      if (saved) setEditing(false);
    });
  };
  if (editing)
    return (
      <form
        className="min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Input
          aria-label="Task title"
          autoFocus
          value={draft}
          disabled={state.busy}
          className="h-7 font-semibold"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setEditing(false);
            }
          }}
        />
      </form>
    );
  if (!state.canEdit) return <h1 className="min-w-0 flex-1 truncate font-semibold">{item.title}</h1>;
  return (
    <h1 className="flex min-w-0 flex-1">
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Rename task ${item.title}`}
        className="-ml-1.5 max-w-full min-w-0 justify-start px-1.5 text-sm! font-semibold"
        onClick={() => {
          setDraft(item.title);
          setEditing(true);
        }}
      >
        <span className="truncate">{item.title}</span>
      </Button>
    </h1>
  );
}

/** Untracks the task; the toast's Undo restores it. Shared by the card's menu and the chat's More menu. */
export async function untrackTask(state: Pick<TaskState, "detail" | "patch" | "reload">) {
  const item = state.detail.workItem;
  if (await state.patch({ archived: true }))
    toast.success("Task untracked. Chat stays in Recents.", {
      action: {
        label: "Undo",
        onClick: () => {
          void workItemsApi
            .get(item.id)
            .then((latest) => workItemsApi.patch(item.id, { version: latest.workItem.version, archived: false }))
            .then(() => state.reload())
            .catch(() => toast.error("Couldn't restore task."));
        },
      },
    });
}

/**
 * Title with the task's options menu: copy link, untrack (with an in-app confirmation). A person's
 * task has no Untrack: it would close only the work item, so it archives from the chat menu instead.
 */
function TaskTitleRow({ state }: { state: TaskState }) {
  const [untrackOpen, setUntrackOpen] = useState(false);
  const item = state.detail.workItem;
  const untrack = () => untrackTask(state);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <TaskTitle state={state} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" className="shrink-0 text-muted-foreground" aria-label="Task options">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() =>
              void navigator.clipboard
                .writeText(`${location.origin}/tasks/${item.id}`)
                .then(() => toast.success("Task link copied"))
                .catch(() => toast.error("Couldn't copy link."))
            }
          >
            <Link2 />
            Copy link
          </DropdownMenuItem>
          {state.canEdit && !isPersonHeldTask(item) && (
            <DropdownMenuItem disabled={state.busy} onSelect={() => setUntrackOpen(true)}>
              Untrack task
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog open={untrackOpen} onOpenChange={setUntrackOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Untrack this task?</AlertDialogTitle>
            <AlertDialogDescription>The chat stays in Recents. You can undo this change.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={state.busy} onClick={() => void untrack()}>
              Untrack task
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function TaskConflict({ state }: { state: TaskState }) {
  const item = state.detail.workItem;
  if (!state.conflict) return null;
  return (
    <div role="alert" className="rounded-md border p-3 text-sm">
      <p>
        This task changed. Your draft is kept. Latest title: <strong>{item.title}</strong> ·{" "}
        {TASK_STAGE_LABELS[item.stage]}
      </p>
      <p className="line-clamp-2">Latest description: {item.description ?? "None"}</p>
      <Button variant="outline" size="sm" onClick={state.acknowledgeConflict}>
        I reviewed the changes — enable overwrite
      </Button>
    </div>
  );
}

/** The whole task card, opened from a chat header's task chip: title, one row of pills, description. */
export function TaskDetails({ chatId, briefStatus }: { chatId: string; briefStatus?: UnsentBriefStatus | null }) {
  const state = useTaskHeader(chatId);
  if (!state.detail) return null;
  const tracked = state as TaskState;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <TaskTitleRow state={tracked} />
      <TaskMetaRow state={tracked} currentChatId={chatId} briefStatus={briefStatus ?? null} />
      <TaskConflict state={tracked} />
      <TaskDescription
        description={tracked.detail.workItem.description}
        canEdit={tracked.canEdit}
        busy={tracked.busy}
        onSave={(description) => tracked.patch({ description })}
      />
    </div>
  );
}
