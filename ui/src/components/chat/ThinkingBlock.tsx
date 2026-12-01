import { type ComponentType, memo, type ReactElement } from "react";
import { displayWorkspacePaths } from "../../lib/workspace-link";

export interface ThinkingContentRendererProps {
  text: string;
  sessionId: string | null;
  onFileClick: ((path: string) => void) | undefined;
}

interface ThinkingBlockProps {
  text: string;
  sessionId: string | null;
  onFileClick: ((path: string) => void) | undefined;
  ContentRenderer: ComponentType<ThinkingContentRendererProps>;
}

export const ThinkingBlock = memo(function ThinkingBlock({
  text,
  sessionId,
  onFileClick,
  ContentRenderer,
}: ThinkingBlockProps): ReactElement {
  return (
    <div className="prose-chat-markdown prose-reasoning-markdown mt-1 min-w-0 text-muted-foreground">
      {/* Only the workspace root is cut before parsing (`./src/a.tsx` stays a linkable project path and
          has no spaces, so `[…](…)` syntax survives); the renderer shows every other path readably. */}
      <ContentRenderer text={displayWorkspacePaths(text)} sessionId={sessionId} onFileClick={onFileClick} />
    </div>
  );
});
