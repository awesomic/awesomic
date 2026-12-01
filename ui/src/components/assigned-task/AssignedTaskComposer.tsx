import { cva } from "class-variance-authority";
import { MessageCircle, Sparkles } from "lucide-react";
import {
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
  useState,
} from "react";
import { InputGroup, InputGroupAddon, InputGroupTextarea, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import type { AssignedComposerMode } from "@/lib/assigned-task";
import type { AgentModelId } from "../../lib/agent-models";
import { ChatSendButton } from "../prompt/chat-send-button";
import { useAssignedMentions } from "./use-assigned-mentions";

const modeItemVariants = cva("gap-1.5 px-3 font-normal! text-muted-foreground aria-checked:text-foreground!", {
  // A thumb needs a taller target than a pointer.
  variants: { mobile: { true: "h-9", false: "h-7" } },
});

const messageSurfaceVariants = cva("", {
  variants: {
    // A phone gets the agent composer's pill, so the two modes read as one control.
    // `!`: the Mira input group's own radius and fill are unlayered and would win otherwise.
    mobile: { true: "h-auto! min-h-13! rounded-3xl! bg-background! pl-2", false: "" },
  },
});

// A long message grows upward; Send stays at the bottom edge where the thumb is.
const sendSlotVariants = cva("justify-end", { variants: { mobile: { true: "self-end py-1.5", false: "" } } });

const messageTextVariants = cva("max-h-[40dvh] min-h-0", {
  variants: { mobile: { true: "py-2.5 text-base", false: "min-h-16 text-sm" } },
});

/**
 * The composer of a task a person assigned. It talks to people by default
 * (Message), and asks the agent only when switched to Ask AI, which shows the
 * regular agent composer with its model picker. The switch sits on top of the
 * composer in both modes, at the bottom of a phone screen where a thumb reaches it.
 */
export function AssignedTaskComposer({
  taskId,
  canRunAgents,
  projectName,
  onModelChange,
  mode,
  onModeChange,
  hint,
  placeholder,
  mobile,
  disabled,
  onSendMessage,
  agentComposer,
}: {
  taskId?: string;
  canRunAgents?: boolean;
  projectName?: string;
  onModelChange?: (model: AgentModelId) => void;
  mode: AssignedComposerMode;
  onModeChange: (mode: AssignedComposerMode) => void;
  hint: string;
  placeholder: string;
  mobile: boolean;
  disabled: boolean;
  /** Resolves true once the message is sent; false leaves the draft for another try. */
  onSendMessage: (text: string) => Promise<boolean>;
  agentComposer: ReactNode;
}): ReactElement {
  // Lives here, not in the message box, so switching to Ask AI and back keeps it.
  const [draft, setDraft] = useState("");
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-center gap-3">
        <ToggleGroup
          type="single"
          value={mode}
          onValueChange={(next) => next && onModeChange(next as AssignedComposerMode)}
          variant="outline"
          spacing={0}
          aria-label="Who this message is for"
        >
          <ToggleGroupItem value="message" className={modeItemVariants({ mobile })}>
            <MessageCircle aria-hidden />
            Message
          </ToggleGroupItem>
          <ToggleGroupItem value="agent" className={modeItemVariants({ mobile })}>
            <Sparkles aria-hidden />
            Ask AI
          </ToggleGroupItem>
        </ToggleGroup>
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground phone:hidden">
          {mode === "message" ? hint : "The agent replies in this chat."}
        </p>
      </div>
      {mode === "agent" ? (
        agentComposer
      ) : (
        <MessageBox
          taskId={taskId}
          canRunAgents={canRunAgents}
          projectName={projectName}
          onAgent={
            onModelChange
              ? (model) => {
                  onModelChange(model);
                  setDraft("");
                  onModeChange("agent");
                }
              : undefined
          }
          draft={draft}
          onDraftChange={setDraft}
          placeholder={placeholder}
          mobile={mobile}
          disabled={disabled}
          onSend={onSendMessage}
        />
      )}
    </div>
  );
}

function MessageBox({
  taskId,
  canRunAgents,
  projectName,
  onAgent,
  draft,
  onDraftChange,
  placeholder,
  mobile,
  disabled,
  onSend,
}: {
  taskId?: string | undefined;
  canRunAgents?: boolean | undefined;
  projectName?: string | undefined;
  onAgent?: ((model: AgentModelId) => void) | undefined;
  draft: string;
  onDraftChange: Dispatch<SetStateAction<string>>;
  placeholder: string;
  mobile: boolean;
  disabled: boolean;
  onSend: (text: string) => Promise<boolean>;
}): ReactElement {
  const mention = useAssignedMentions({
    value: draft,
    setValue: onDraftChange,
    onAgent,
    taskId,
    canRunAgents,
    projectName,
  });
  const [sending, setSending] = useState(false);
  const canSend = !disabled && !sending && draft.trim().length > 0;

  const send = async () => {
    if (!canSend) return;
    const text = draft;
    // The message is already drawn in the chat, so the box clears at once; a failed
    // send puts the words back unless the person has started a new message.
    onDraftChange("");
    setSending(true);
    const sent = await onSend(mention.serialize(text));
    setSending(false);
    if (!sent) onDraftChange((current) => current || text);
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!event.nativeEvent.isComposing && !event.shiftKey && mention.onKey(event.key)) {
      event.preventDefault();
      return;
    }
    // A phone keyboard's return key writes a new line; the button sends.
    if (mobile || event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  };

  return (
    <form onSubmit={onSubmit} data-chat-composer className="relative">
      {mention.node}
      <InputGroup className={messageSurfaceVariants({ mobile })}>
        <InputGroupTextarea
          {...mention.ariaProps}
          value={draft}
          onChange={(event) => mention.onChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          aria-label="Message"
          enterKeyHint={mobile ? "enter" : "send"}
          rows={mobile ? 1 : 2}
          className={messageTextVariants({ mobile })}
        />
        <InputGroupAddon align={mobile ? "inline-end" : "block-end"} className={sendSlotVariants({ mobile })}>
          <ChatSendButton disabled={!canSend} />
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
