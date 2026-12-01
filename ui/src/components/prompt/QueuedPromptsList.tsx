import { Loader2, X } from "lucide-react";
import type { PromptAttachment, SendMessageArtifactContext, SendMessageVideoContext } from "@/api/agent-session";
import { Button, Textarea, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { chatMentionsToPlainText } from "../../lib/chat-mentions";
import type { ServerQueuedPrompt } from "./use-server-queued-prompts";

/** A message this screen holds until the running turn ends; it stays editable until it is sent. */
export interface QueuedPrompt {
  id: string;
  content: string;
  skillIds: string[];
  skillPlacements: Array<{ skillId: string; versionId?: string; insertAt: number }>;
  appIds: string[];
  attachments: PromptAttachment[];
  /** Snapshot of the open artifact target when this prompt entered the queue. */
  artifactContext: SendMessageArtifactContext | null;
  /** Snapshot of the canvas target when this prompt entered the queue. */
  videoContext: SendMessageVideoContext | null;
  stagedCommentIds?: string[];
  stagedCommentTaskId?: string;
}

interface QueuedPromptsListProps {
  /** Held by the server; read-only because the server cannot edit or cancel them. */
  serverQueuedPrompts: readonly ServerQueuedPrompt[];
  queuedPrompts: readonly QueuedPrompt[];
  disabled: boolean;
  sendingQueuedId: string | null;
  onEdit: (id: string, content: string) => void;
  onRemoveAttachment: (promptId: string, attachmentIndex: number) => void;
  onDelete: (id: string) => void;
}

/** Messages waiting for the next turn, numbered in the order they will run. */
export function QueuedPromptsList({
  serverQueuedPrompts,
  queuedPrompts,
  disabled,
  sendingQueuedId,
  onEdit,
  onRemoveAttachment,
  onDelete,
}: QueuedPromptsListProps) {
  if (serverQueuedPrompts.length + queuedPrompts.length === 0) return null;
  return (
    <fieldset
      className="flex flex-col gap-1 rounded-md border border-border bg-muted p-1.5"
      aria-label="Queued messages"
    >
      {serverQueuedPrompts.map((item, index) => (
        <div key={item.id} className="flex items-start gap-1.5">
          <span className="mt-1 shrink-0 text-studio-chat-meta font-medium text-muted-foreground">#{index + 1}</span>
          <p className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words px-2 py-1 text-studio-chat-ui text-muted-foreground">
            <span className="sr-only">Queued message {index + 1}, runs after this turn: </span>
            {chatMentionsToPlainText(item.content) || "Attachments"}
          </p>
        </div>
      ))}
      {queuedPrompts.map((item, localIndex) => {
        const index = serverQueuedPrompts.length + localIndex;
        return (
          <div key={item.id} className="flex items-start gap-1.5">
            <span className="mt-1.5 shrink-0 text-studio-chat-meta font-medium text-muted-foreground">
              #{index + 1}
            </span>
            <Textarea
              className="min-h-8 flex-1 resize-none rounded-md border border-border bg-background px-2 py-1 text-studio-chat-ui text-muted-foreground focus:text-foreground focus:outline-none"
              value={chatMentionsToPlainText(item.content)}
              onChange={(e) => onEdit(item.id, e.target.value)}
              disabled={disabled || sendingQueuedId === item.id}
              aria-label={`Queued message ${index + 1}`}
            />
            {item.attachments.map((attachment, attachmentIndex) => (
              <Button
                key={`${attachment.fileId}:${attachment.insertAt ?? "end"}`}
                type="button"
                variant="outline"
                size="xs"
                disabled={disabled || sendingQueuedId === item.id}
                onClick={() => onRemoveAttachment(item.id, attachmentIndex)}
                className="max-w-40"
                aria-label={`Remove ${attachment.name} from queued message ${index + 1}`}
              >
                <span className="truncate">{attachment.name}</span>
                <X className="size-3 shrink-0" />
              </Button>
            ))}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onDelete(item.id)}
                  disabled={disabled || sendingQueuedId === item.id}
                  aria-label={`Delete queued message ${index + 1}`}
                >
                  {sendingQueuedId === item.id ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <X className="size-3.5" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete queued message</TooltipContent>
            </Tooltip>
          </div>
        );
      })}
    </fieldset>
  );
}
