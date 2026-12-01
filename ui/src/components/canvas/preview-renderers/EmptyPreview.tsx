import type { ReactElement } from "react";

export type EmptyReason = "no-session" | "no-artifact" | "unknown-type";

interface EmptyPreviewProps {
  reason: EmptyReason;
  path?: string;
  className?: string;
}

const MESSAGES: Record<EmptyReason, string> = {
  "no-session": "Start a chat to see the agent's workspace.",
  "no-artifact": "Agent is ready. Ask anything — questions, code, designs, decks, data — or upload context files.",
  "unknown-type": "Selected file has no preview. Open it in the files panel to view the raw bytes.",
};

export function EmptyPreview({ reason, className }: EmptyPreviewProps): ReactElement {
  return (
    <div
      className={[
        "flex h-full items-center justify-center px-6 text-center text-xs text-muted-foreground",
        className ?? "",
      ].join(" ")}
    >
      {MESSAGES[reason]}
    </div>
  );
}
