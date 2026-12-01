import { toast } from "sonner";
import type { TaskNotificationFollowingController } from "../../hooks/use-task-notification-following";
import { Button } from "../ui";

interface TaskNotificationFollowControlProps {
  controller: TaskNotificationFollowingController;
}

export function TaskNotificationFollowControl({ controller }: TaskNotificationFollowControlProps) {
  const toggle = async () => {
    if (controller.busy) return;
    const next = !controller.following;
    try {
      const result = await controller.mutate(next);
      if (!result.applied) return;
      toast.success(result.following ? "Following this chat" : "Notifications muted for this chat");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update chat notifications");
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">Chat notifications</p>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
          {controller.following
            ? "You’ll get updates when this chat needs you or finishes."
            : "This chat won’t send you updates."}
        </p>
      </div>
      <Button
        type="button"
        variant={controller.following ? "secondary" : "outline"}
        size="sm"
        disabled={controller.busy}
        onClick={toggle}
      >
        {controller.busy ? "Saving…" : controller.following ? "Unfollow" : "Follow"}
      </Button>
    </div>
  );
}
