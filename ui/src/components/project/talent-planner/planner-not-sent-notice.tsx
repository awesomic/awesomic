import { Clock } from "lucide-react";
import type { ReactElement } from "react";
import type { TalentTaskType } from "@/api/talent-task-types";
import { Alert, AlertDescription } from "@/components/ui";
import type { TalentPlannerStep } from "./use-talent-planner";

/**
 * Why a Planner task has not reached matching: the client is still writing it, the last step will
 * save it rather than send it (a locked type, or a task that would start On hold), or a saved task waits
 * for a trial or plan.
 */
export type NotSentReason =
  | { kind: "planning" }
  | { kind: "saving"; waitingFor: "trial" | "plan" | "hold" }
  | { kind: "held"; waitingFor: "trial" | "plan" };

export function notSentCopy(reason: NotSentReason): { title: string; body: string } {
  if (reason.kind === "held") {
    const until = reason.waitingFor === "trial" ? "your 48h trial starts" : "you choose a plan";
    return {
      title: "Not sent to matching yet",
      body: `On hold until ${until}. Then it goes to matching right away.`,
    };
  }
  if (reason.kind === "saving") {
    // An On hold save names no remedy (`will_start_on_hold` is a full plan or a zero pay-as-you-go
    // balance); the footer note right below the buttons says what happens to the task.
    if (reason.waitingFor === "hold")
      return { title: "Not sent to matching yet", body: "Finish this step to save it." };
    const until = reason.waitingFor === "trial" ? "your 48h trial starts" : "you choose a plan";
    return {
      title: "Not sent to matching yet",
      body: `Finish this step to save it. It goes to matching once ${until}.`,
    };
  }
  return {
    title: "Not sent to matching yet",
    body: "Talents can't see your task until you send it. Finish these two steps to send it.",
  };
}

/**
 * The line's reason on the open Planner question. It follows the last step's own rule
 * (`plannerPurchaseAction`): a type a trial or plan unlocks is saved first, and so is any task that
 * would start On hold, so the line never promises a send the footer right below it takes back.
 */
export function plannerNotSentReason(input: {
  step: TalentPlannerStep;
  type: Pick<TalentTaskType, "requires"> | null;
  startsOnHold: boolean;
}): NotSentReason {
  if (input.step !== "description" || input.type === null) return { kind: "planning" };
  if (input.type.requires !== null) return { kind: "saving", waitingFor: input.type.requires };
  return input.startsOnHold ? { kind: "saving", waitingFor: "hold" } : { kind: "planning" };
}

/**
 * The Planner shows the line only above an open question (the type, or the description of a known
 * type), never while it prepares, while a send is in flight, or after a send whose outcome is unknown.
 */
export function plannerNotSentShown(input: {
  step: TalentPlannerStep;
  hasType: boolean;
  sending: boolean;
  sendFailed: boolean;
}): boolean {
  if (input.sending || input.sendFailed) return false;
  if (input.step === "type") return true;
  if (input.step === "description") return input.hasType;
  return false;
}

/**
 * The line docked right above the open question or the hold card (#5176): a Planner task is not with
 * any talent until it is sent, so the client never waits for a match that hasn't started.
 */
export function PlannerNotSentNotice({ reason }: { reason: NotSentReason }): ReactElement {
  const copy = notSentCopy(reason);
  return (
    // A status, not an alert: it describes where the task stands and never interrupts.
    <Alert
      role="status"
      variant="warning"
      data-testid="planner-not-sent-notice"
      className="rounded-xl px-3 py-2 text-sm has-[>svg]:gap-x-2"
    >
      <Clock aria-hidden="true" className="size-4" />
      <AlertDescription className="text-sm">
        <span className="font-medium text-foreground">{`${copy.title}.`}</span> {copy.body}
      </AlertDescription>
    </Alert>
  );
}
