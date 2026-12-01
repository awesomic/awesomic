import { type ReactElement, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchSessionProject, type SessionProject } from "@/api/session-project";
import { ChevronRightIcon } from "@/components/icons";
import { Button } from "@/components/ui";

export function ViewProjectButton({ sessionId }: { sessionId: string }): ReactElement | null {
  const navigate = useNavigate();
  const [project, setProject] = useState<SessionProject | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProject(null);
    fetchSessionProject(sessionId)
      .then((next) => {
        if (!cancelled) setProject(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  if (!project) return null;

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7! max-w-40 gap-1 px-2 text-xs font-normal! text-muted-foreground sm:max-w-80"
      onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}`)}
    >
      <span className="shrink-0">View project:</span>
      <span className="min-w-0 truncate text-foreground">{project.name}</span>
      <ChevronRightIcon className="size-3.5 shrink-0" />
    </Button>
  );
}
