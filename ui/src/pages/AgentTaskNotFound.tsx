import { FileQuestion } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui";

/**
 * Confirmed-absent view for `/tasks/:taskId`. `AgentV2Page` renders this only
 * once it has a definitive 404 from `fetchTaskDetail` — a transient/network
 * error keeps the loading state and stays retryable instead of landing here
 * (see `taskConfirmedAbsent` in AgentV2Page.tsx).
 *
 * Before this existed, a genuinely-deleted task spun the whole page in an
 * indefinite loading state with no way out: production evidence showed one
 * client sending 284 requests over 40+ minutes to a task that returned 404
 * every time.
 */
export function AgentTaskNotFound({
  embedded = false,
  title = "Chat not found",
  description = "This chat doesn't exist or you no longer have access to it. It may have been deleted.",
}: {
  embedded?: boolean;
  /** The Talent task page reuses this view with its own words for a missing Marketplace task. */
  title?: string;
  description?: string;
}) {
  return (
    <div
      className={
        embedded
          ? "style-mira flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center text-foreground"
          : "style-mira flex h-app-screen flex-col items-center justify-center gap-3 bg-background px-6 text-center text-foreground"
      }
    >
      <FileQuestion className="size-8 text-muted-foreground" aria-hidden />
      <h1 className="font-heading text-lg font-semibold">{title}</h1>
      <p className="max-w-sm text-sm text-muted-foreground">{description}</p>
      <Button asChild variant="outline" className="mt-2">
        <Link to="/projects">Back to Awesomic</Link>
      </Button>
    </div>
  );
}
