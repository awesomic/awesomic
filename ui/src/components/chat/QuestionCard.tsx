import { type ChangeEvent, memo, type ReactElement, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  type AgentEventPayload,
  type AgentReasoningEffort,
  type AgentSessionStatus,
  answerAgentQuestion,
  interruptSession,
  ReasoningTierChoiceRequiredError,
} from "../../api/agent-session";
import { getReasoningLevel } from "../../lib/agent-models";
import { displayPaths } from "../../lib/display-paths";
import {
  runTaskConversationMutation,
  type TaskConversationAccessLossHandler,
} from "../../lib/task-conversation-access-loss";
import { CheckIcon } from "../icons";
import { Button, Field, FieldContent, FieldDescription, FieldLabel, RadioGroup, RadioGroupItem, Textarea } from "../ui";
import { Checkbox } from "../ui/checkbox";

type QuestionPayload = Extract<AgentEventPayload, { type: "agent_question" }>;

const tierListFormat = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * The statuses a Stop can leave the session in that open the composer. Named
 * rather than "anything but running": an interrupt can answer 200 with the turn
 * still running (a release overlap) or with a status a newer state won, and
 * sending the person to a composer that stays locked strands them again.
 */
const COMPOSER_OPEN_AFTER_STOP: ReadonlySet<AgentSessionStatus> = new Set(["interrupted", "idle", "error"]);
type AnswerPayload = Extract<AgentEventPayload, { type: "agent_answer" }>;

interface QuestionCardProps {
  sessionId: string;
  question: QuestionPayload;
  answer?: AnswerPayload;
  elapsedLabel?: string | undefined;
  readOnly?: boolean;
  readOnlyLabel?: string;
  onAccessLoss?: TaskConversationAccessLossHandler;
}

export const QuestionCard = memo(function QuestionCard({
  sessionId,
  question,
  answer,
  elapsedLabel,
  readOnly = false,
  readOnlyLabel = "Archived question",
  onAccessLoss,
}: QuestionCardProps): ReactElement {
  void elapsedLabel;
  const idBase = useId();
  const answeredIds = answer?.selectedOptionIds ?? question.selectedOptionIds ?? [];
  const answeredText = answer?.freeText ?? question.freeText ?? "";
  const [selectedIds, setSelectedIds] = useState<string[]>(answeredIds);
  const [freeText, setFreeText] = useState(answeredText ?? "");
  const [submitting, setSubmitting] = useState(false);
  // The tiers the model runs when the chat's standing tier is one it no longer
  // runs (#2988). The answer resumes a turn that was already admitted, so it
  // never carries a tier: the composer is disabled while this card waits, so
  // the card offers Stop, and the tier is picked in the composer, whose turn
  // goes through admission like every other.
  const [tierChoices, setTierChoices] = useState<AgentReasoningEffort[] | null>(null);
  const [stopState, setStopState] = useState<"idle" | "stopping" | "stopped">("idle");

  const answered = Boolean(answer) || question.status === "answered";
  const interactionDisabled = answered || submitting || readOnly;
  const canSubmit =
    !interactionDisabled && (selectedIds.length > 0 || (question.allowFreeText && freeText.trim().length > 0));

  const activeIds = answered ? answeredIds : selectedIds;
  const selectedLabels = useMemo(() => {
    const selected = new Set(activeIds);
    return question.options.filter((option) => selected.has(option.id)).map((option) => option.label);
  }, [activeIds, question.options]);

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await runTaskConversationMutation(
        () =>
          answerAgentQuestion(sessionId, question.questionId, {
            selectedOptionIds: selectedIds,
            freeText: question.allowFreeText ? freeText : null,
          }),
        onAccessLoss,
      );
    } catch (err) {
      if (err instanceof ReasoningTierChoiceRequiredError) {
        setTierChoices(err.choices);
      } else {
        toast.error(`Couldn't send answer: ${err instanceof Error ? displayPaths(err.message) : "unknown error"}`);
      }
      setSubmitting(false);
    }
  }

  async function stopAgent(): Promise<void> {
    setStopState("stopping");
    try {
      const response = await runTaskConversationMutation(() => interruptSession(sessionId), onAccessLoss);
      if (response.status && COMPOSER_OPEN_AFTER_STOP.has(response.status)) {
        setStopState("stopped");
        return;
      }
      setStopState("idle");
      toast.error("The agent is still finishing — try Stop again in a moment");
    } catch {
      setStopState("idle");
      toast.error("Couldn't stop the agent — please try again");
    }
  }

  function toggleOption(id: string): void {
    if (interactionDisabled) return;
    setSelectedIds((current) => {
      if (!question.multiSelect) return current.includes(id) ? [] : [id];
      return current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
    });
  }

  return (
    <div
      data-question-id={question.questionId}
      className="flex flex-col gap-2 rounded-lg bg-card px-4 py-4 text-xs ring-1 ring-foreground/10"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">{displayPaths(question.header)}</span>
            {answered ? (
              <>
                <CheckIcon className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                <span className="sr-only">answered</span>
              </>
            ) : null}
          </div>
          <p className="mt-2 whitespace-pre-line text-sm font-medium text-foreground">
            {displayPaths(question.question)}
          </p>
        </div>
      </div>

      {question.options.length > 0 ? (
        question.multiSelect ? (
          <fieldset aria-label="Options" className="flex flex-col gap-1.5">
            {question.options.map((option) => {
              const id = `${idBase}-${option.id}`;
              const selected = activeIds.includes(option.id);
              return (
                <FieldLabel key={option.id} htmlFor={id}>
                  <Field orientation="horizontal">
                    <FieldContent>
                      <div className="font-medium">{displayPaths(option.label)}</div>
                      <FieldDescription>{displayPaths(option.description)}</FieldDescription>
                    </FieldContent>
                    <Checkbox
                      id={id}
                      checked={selected}
                      onCheckedChange={() => toggleOption(option.id)}
                      disabled={interactionDisabled}
                    />
                  </Field>
                </FieldLabel>
              );
            })}
          </fieldset>
        ) : (
          <RadioGroup
            value={activeIds[0] ?? ""}
            onValueChange={(value: string) => toggleOption(value)}
            disabled={interactionDisabled}
            aria-label="Options"
            className="gap-1.5"
          >
            {question.options.map((option) => {
              const id = `${idBase}-${option.id}`;
              return (
                <FieldLabel key={option.id} htmlFor={id}>
                  <Field orientation="horizontal">
                    <FieldContent>
                      <div className="font-medium">{displayPaths(option.label)}</div>
                      <FieldDescription>{displayPaths(option.description)}</FieldDescription>
                    </FieldContent>
                    <RadioGroupItem id={id} value={option.id} />
                  </Field>
                </FieldLabel>
              );
            })}
          </RadioGroup>
        )
      ) : null}

      {question.allowFreeText ? (
        <div>
          <Textarea
            className="min-h-20"
            value={answered ? (answeredText ?? "") : freeText}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setFreeText(event.target.value)}
            disabled={interactionDisabled}
            placeholder="Custom reply or extra details"
          />
        </div>
      ) : null}

      {tierChoices && !answered ? (
        <div className="flex flex-col items-start gap-2" data-reasoning-tier-refusal>
          <p className="text-xs text-muted-foreground">
            {stopState === "stopped"
              ? `Agent stopped. Choose ${tierLabels(tierChoices)} in the composer and send your answer there.`
              : `This model no longer runs the reasoning level this chat was on. Stop the agent, then choose ${tierLabels(tierChoices)} in the composer and send your answer there.`}
          </p>
          {stopState !== "stopped" && !readOnly ? (
            <Button variant="outline" size="sm" disabled={stopState === "stopping"} onClick={() => void stopAgent()}>
              {stopState === "stopping" ? "Stopping" : "Stop agent"}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {readOnly && !answered
            ? readOnlyLabel
            : selectedLabels.length > 0
              ? selectedLabels.join(", ")
              : answeredText || ""}
        </span>
        {!answered ? (
          <Button size="default" onClick={() => void submit()} disabled={!canSubmit}>
            {submitting ? "Sending" : "Submit"}
          </Button>
        ) : null}
      </div>
    </div>
  );
});

function tierLabels(tiers: readonly AgentReasoningEffort[]): string {
  return tierListFormat.format(tiers.map((tier) => getReasoningLevel(tier).label));
}
