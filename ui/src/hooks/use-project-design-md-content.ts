import { useEffect, useState } from "react";
import { getProjectDesignMd } from "../api/design-md";

/**
 * The project's effective DESIGN.md text, or null when it has none or it could
 * not be read. The chat's context-window meter counts it as part of every turn.
 */
export function useProjectDesignMdContent(projectId: string | null): string | null {
  const [content, setContent] = useState<string | null>(null);
  useEffect(() => {
    if (!projectId) {
      setContent(null);
      return;
    }
    let cancelled = false;
    void getProjectDesignMd(projectId)
      .then((resolution) => {
        if (cancelled) return;
        const effective = resolution.effective.trim();
        setContent(effective.length > 0 ? effective : null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setContent(null);
        // eslint-disable-next-line no-console
        console.warn("[AgentV2Page] failed to load DESIGN.md context", err);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);
  return content;
}
