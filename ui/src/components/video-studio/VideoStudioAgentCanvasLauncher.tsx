import { Loader2, PanelRightOpen } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { getOrCreateVideoAgentTask } from "@/api/video-studio";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";
import { buildVideoStudioAgentCanvasHref } from "@/lib/video-studio-handoff";
import { useVideoStudioStore } from "@/stores/video-studio-store";

export function VideoStudioAgentCanvasLauncher({
  videoProjectId,
  videoTitle,
  className,
  variant = "default",
}: {
  videoProjectId: string;
  videoTitle: string;
  className?: string;
  /** The editor header keeps Export as its only primary, so it asks for `outline`. */
  variant?: "default" | "outline";
}) {
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);

  const handleOpen = async () => {
    if (opening) return;
    setOpening(true);
    try {
      const canvas = useVideoStudioStore.getState();
      if (canvas.projectId !== videoProjectId) {
        toast.error("Couldn't open Agent Canvas — this canvas is still loading. Try again in a moment.");
        return;
      }
      try {
        await canvas.flush();
      } catch {
        toast.error("Couldn't open Agent Canvas — save or reload the canvas conflict, then try again.");
        return;
      }
      const task = await getOrCreateVideoAgentTask(videoProjectId);
      navigate(buildVideoStudioAgentCanvasHref(task.taskId, videoProjectId), { viewTransition: true });
    } catch (error) {
      toast.error(`Couldn't open Agent Canvas — ${error instanceof Error ? error.message : "try again"}`);
    } finally {
      setOpening(false);
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      onClick={() => void handleOpen()}
      disabled={opening}
      title={`Continue ${videoTitle}'s agent chat while this video stays open on the right`}
      className={cn("shrink-0", className)}
    >
      {opening ? <Loader2 className="size-4 animate-spin" /> : <PanelRightOpen className="size-4" />}
      {opening ? "Opening…" : "Open Agent Canvas"}
    </Button>
  );
}
