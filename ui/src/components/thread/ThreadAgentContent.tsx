import type { ThreadTimelineMessage } from "../../api/chat-agent";
import { AssistantMarkdown } from "../chat/assistant-markdown";
import { FileWriteCard } from "../chat/FileWriteCard";
import { QuestionCard } from "../chat/QuestionCard";
import { ToolUseCard } from "../chat/ToolUseCard";
/** Reuses the existing public agent projection; no provider-private data crosses this view. */
export function ThreadAgentContent({
  message,
  canEdit,
  toolResult,
}: {
  message: ThreadTimelineMessage;
  canEdit: boolean;
  toolResult?: { output: unknown; isError: boolean } | undefined;
}) {
  const item = message.agentDisplay,
    event = message.agentEvent?.content;
  if (item?.type === "question")
    return (
      <QuestionCard
        sessionId={item.sourceSessionId}
        question={{
          type: "agent_question",
          questionId: item.questionId,
          header: item.header,
          question: item.question,
          options: item.options.map((option) => ({ ...option, preview: option.preview ?? undefined })),
          multiSelect: item.multiSelect,
          allowFreeText: item.allowFreeText,
          status: item.status,
          selectedOptionIds: item.selectedOptionIds,
          freeText: item.freeText,
        }}
        readOnly={!canEdit}
        readOnlyLabel="You need edit access to answer"
      />
    );
  if (item?.type === "file")
    return (
      <FileWriteCard
        sessionId={item.sourceSessionId}
        path={item.path}
        size={item.size}
        mimeType={item.mimeType}
        deleted={item.deletedAt !== null}
      />
    );
  if (item?.type === "error")
    return (
      <p
        role="alert"
        className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
      >
        {item.message}
      </p>
    );
  if (item?.type === "answer") return <p className="text-sm text-muted-foreground">{item.text}</p>;
  if (event?.type === "tool_use")
    return (
      <ToolUseCard
        toolName={event.toolName}
        input={event.input}
        pending={!toolResult}
        result={toolResult?.output}
        isError={toolResult?.isError ?? false}
      />
    );
  if (event?.type === "thinking")
    return (
      <details className="text-sm text-muted-foreground">
        <summary>Thinking</summary>
        <AssistantMarkdown text={event.text} sessionId={null} onFileClick={undefined} />
      </details>
    );
  // Every thread message lands here, so only the agent's own replies turn showcase tokens into examples.
  return (
    <AssistantMarkdown
      text={message.body}
      sessionId={null}
      onFileClick={undefined}
      showcaseExamples={message.source === "agent"}
    />
  );
}
