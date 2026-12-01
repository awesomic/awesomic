import { Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui";
import { useTalentTaskTypes } from "@/hooks/use-talent-task-types";
import { composerNoticeRowVariants } from "./composer-notice-row";
import type { HumanTaskTypeState } from "./use-human-task-type";

/**
 * The Human composer's task type (#4990): the type decides who is matched, so it is settled here,
 * once, before the first message sends the task to matching. Pre-filled and editable; hidden while
 * the Admin switch is off, which keeps today's flow.
 */
export function HumanTaskTypeSelect({
  taskType,
  disabled,
}: {
  taskType: HumanTaskTypeState;
  disabled?: boolean;
}): ReactElement | null {
  const catalog = useTalentTaskTypes(taskType.enabled === true);
  const types = catalog.data?.canSubmit ? catalog.data.taskTypes : [];
  if (taskType.enabled !== true || types.length === 0) return null;
  return (
    <div className={composerNoticeRowVariants({ tone: "muted" })} data-testid="human-task-type-row">
      <span className="shrink-0">Task type</span>
      <Select value={taskType.taskTypeId ?? ""} onValueChange={taskType.choose} disabled={disabled === true}>
        <SelectTrigger size="sm" aria-label="Task type" className="min-w-0 max-w-64">
          <SelectValue placeholder="Choose a task type" />
        </SelectTrigger>
        <SelectContent>
          {types.map((type) => (
            <SelectItem key={type.id} value={type.id}>
              {type.title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {taskType.source === "inferred" ? (
        <span className="flex min-w-0 items-center gap-1 truncate text-xs">
          <Sparkles className="size-3.5 shrink-0" />
          Suggested from your request
        </span>
      ) : null}
    </div>
  );
}
