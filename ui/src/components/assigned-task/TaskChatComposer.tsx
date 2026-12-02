import { MessageCircle } from "lucide-react";
import { type ReactElement, type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui";
import type { AssignedTaskView } from "../../hooks/use-assigned-task-view";
import type { AgentModelId } from "../../lib/agent-models";
import { AgentPauseButton } from "../prompt/agent-pause-button";
import { type ComposerMention, MessageComposer } from "../prompt/composer-agent-chip/MessageComposer";
import { AssignedTaskComposer } from "./AssignedTaskComposer";
import { handBackFromAgent, handOffToAgent } from "./use-assigned-mentions";
import { useTaskComposerSource } from "./use-task-composer-source";

interface TaskComposerProps {
  taskId: string;
  projectId: string | null;
  project: { name: string; currentUserCanEdit?: boolean } | null;
  view: AssignedTaskView;
  mobile: boolean;
  disabled: boolean;
  /** An agent turn is running in this task. */
  running: boolean;
  /** The running turn is being paused. */
  stopping: boolean;
  /** Pauses the running turn; absent before the task has an agent session. */
  onStop?: (() => void) | undefined;
  onModelChange: (model: AgentModelId) => void;
  onSendMessage: (text: string) => Promise<boolean>;
  /** The task's agent composer (model picker, Send, Stop). */
  agentComposer: ReactNode;
}

/**
 * The composer of a task a person is on. Chat v1 uses the chat composer: a message
 * goes to people, and picking @agent hands the draft to the agent composer until the
 * person sends it there or goes back. While an agent runs the people composer stays
 * usable, with the agent's pause control beside Send.
 * Without chat v1 it is main's Message / Ask AI composer.
 */
export function TaskChatComposer({ chatV1, ...props }: TaskComposerProps & { chatV1: boolean }): ReactElement {
  if (!chatV1) {
    const { view, project } = props;
    return (
      <AssignedTaskComposer
        taskId={props.taskId}
        canRunAgents={project?.currentUserCanEdit === true}
        projectName={project?.name ?? "this project"}
        onModelChange={props.onModelChange}
        mode={view.composerMode}
        onModeChange={view.setComposerMode}
        hint={view.messageHint}
        placeholder={view.messagePlaceholder}
        mobile={props.mobile}
        disabled={props.disabled}
        onSendMessage={props.onSendMessage}
        agentComposer={props.agentComposer}
      />
    );
  }
  return <TaskPeopleComposer {...props} />;
}

function TaskPeopleComposer({
  taskId,
  projectId,
  project,
  view,
  mobile,
  disabled,
  running,
  stopping,
  onStop,
  onModelChange,
  onSendMessage,
  agentComposer,
}: TaskComposerProps): ReactElement {
  // The agent draft from before the handoff, so Back to message can undo it.
  const agentDraftBefore = useRef("");
  const [handedBack, setHandedBack] = useState<{ text: string; mentions: ComposerMention[] } | undefined>();
  const source = useTaskComposerSource({
    taskId,
    projectId,
    projectName: project?.name ?? "this project",
    canRunAgents: project?.currentUserCanEdit === true,
    placeholder: view.messagePlaceholder,
    onSendNote: onSendMessage,
    onAgentPicked: (agent, text, mentions) => {
      agentDraftBefore.current = handOffToAgent(taskId, text, mentions, agent.model as AgentModelId, onModelChange);
      setHandedBack(undefined);
      view.setComposerMode("agent");
    },
  });
  // The handoff is the person's own pick; it ends when they send to the agent
  // (the page returns to "message") or go back, never when a run settles.
  if (view.composerMode === "agent")
    return (
      <div className="flex flex-col gap-2" data-task-agent-handoff>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => {
            setHandedBack(handBackFromAgent(taskId, agentDraftBefore.current));
            view.setComposerMode("message");
          }}
        >
          <MessageCircle aria-hidden />
          Back to message
        </Button>
        {agentComposer}
      </div>
    );
  return (
    <MessageComposer
      source={source}
      disabled={disabled}
      initialDraft={handedBack}
      stopAction={
        running ? (
          <AgentPauseButton
            onStop={() => onStop?.()}
            pausing={stopping}
            disabled={!onStop}
            shape={mobile ? "round" : "square"}
          />
        ) : null
      }
    />
  );
}
