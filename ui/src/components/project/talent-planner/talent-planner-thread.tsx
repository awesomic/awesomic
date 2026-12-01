import { Check, LoaderCircle, Paperclip } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import type { TalentTaskType } from "@/api/talent-task-types";
import {
  Badge,
  Button,
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@/components/ui";
import { isNativeShell } from "@/lib/runtime-platform";
import { talentPlannerTypeOptions, talentTaskTypeLabel } from "@/lib/talent-task-type-presentation";
import {
  type PlannerPurchaseAction,
  type PlannerSendNext,
  type PlannerTrialOffer,
  plannerPurchaseAction,
  plannerPurchaseHint,
} from "./lead-trial";
import type { TalentPlanner, TalentPlannerState } from "./use-talent-planner";

const PREPARING_STEPS = [
  "Reading your request",
  "Finding the right task type",
  "Drafting the description from that type",
] as const;

const QUESTIONS = 2;

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * Talent task Planner mode (#5162), the thread of the Planner page: the request as written,
 * "Preparing your task" while the type is inferred and each settled answer. No pre-matching talents
 * show here (#5174): the count can be wrong and the faces should not steer the type.
 * Copy and layout follow the approved prototype; nothing is sent until "Send to matching".
 */
export function TalentPlannerThread({
  state,
  catalog,
}: {
  state: TalentPlannerState;
  catalog: readonly TalentTaskType[];
}): ReactElement {
  const type = catalog.find((candidate) => candidate.id === state.typeId) ?? null;
  return (
    <div className="flex flex-col gap-3" data-testid="talent-planner">
      <div className="ml-auto flex max-w-xl flex-col gap-1 rounded-2xl border border-border bg-card px-3 py-2">
        <span className="text-xs font-medium text-muted-foreground">You</span>
        <p className="text-sm break-words whitespace-pre-wrap text-foreground">{state.prompt}</p>
      </div>
      {state.step === "preparing" ? (
        <Preparing />
      ) : state.step === "type" ? (
        <Answered label="Task prepared · 2 quick questions" />
      ) : (
        <Answered label={`Task type: ${type ? talentTaskTypeLabel(type) : ""}`} />
      )}
    </div>
  );
}

/** The open question, docked where the message box sits on the task page. */
export function TalentPlannerQuestion({
  planner,
  state,
  catalog,
  preferredTalentName,
  files,
  sending,
  trial,
  startsOnHold,
  onAddFiles,
  onSend,
}: {
  planner: TalentPlanner;
  state: TalentPlannerState;
  catalog: readonly TalentTaskType[];
  /** The talent picked in the composer's "Assign to" (still sent first); null for the regular matching. */
  preferredTalentName: string | null;
  files: readonly { id: string; name: string }[];
  sending: boolean;
  /** The buyer's 48h trial offer, for a client with no plan (#4973). */
  trial: PlannerTrialOffer;
  /** Every slot of the client's plan is in use (`plannerStartsOnHold`): the task is saved On hold (#5177). */
  startsOnHold: boolean;
  onAddFiles: () => void;
  onSend: (next: PlannerSendNext) => void;
}): ReactElement | null {
  const type = catalog.find((candidate) => candidate.id === state.typeId) ?? null;
  if (state.step === "type") return <TypeQuestion planner={planner} state={state} catalog={catalog} trial={trial} />;
  if (!type) return null;
  const typeLabel = talentTaskTypeLabel(type);
  if (state.step === "description") {
    return (
      <DescriptionQuestion
        planner={planner}
        state={state}
        talentName={preferredTalentName ? firstName(preferredTalentName) : null}
        typeLabel={typeLabel}
        purchase={plannerPurchaseAction(trial, type, !isNativeShell(), startsOnHold)}
        files={files}
        sending={sending}
        onAddFiles={onAddFiles}
        onSend={onSend}
      />
    );
  }
  return null;
}

function Preparing(): ReactElement {
  return (
    <div role="status" aria-live="polite" className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
        Preparing your task
      </div>
      <ul className="flex flex-col gap-1.5 text-sm">
        {PREPARING_STEPS.map((label, index) => (
          // The request is read at once; the type is what the planner waits for.
          <li
            key={label}
            className={cn("flex items-center gap-2", index < 2 ? "text-foreground" : "text-muted-foreground")}
          >
            {index === 0 ? (
              <Check aria-hidden="true" className="size-3.5 text-success" />
            ) : index === 1 ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
            ) : (
              <span aria-hidden="true" className="size-3.5 rounded-full border border-border" />
            )}
            {label}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Two quick questions are coming. They show up below, in place of the message box.
      </p>
    </div>
  );
}

function Answered({ label }: { label: string }): ReactElement {
  return (
    <div className="inline-flex w-fit max-w-full items-center gap-2 rounded-full border border-border px-3 py-1 text-sm text-muted-foreground">
      <Check aria-hidden="true" className="size-3.5 shrink-0 text-success" />
      <span className="min-w-0 truncate">{label}</span>
    </div>
  );
}

function QuestionCard({
  position,
  layer,
  title,
  hint,
  children,
  footer,
}: {
  position: 1 | 2;
  layer: string;
  title: string;
  hint: string;
  children: ReactNode;
  footer: ReactNode;
}): ReactElement {
  return (
    <section
      aria-label={`Question ${position} of ${QUESTIONS}`}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1" aria-hidden="true">
          {[1, 2].map((dot) => (
            <span
              key={dot}
              className={cn(
                "h-1 w-5 rounded-full bg-border",
                dot < position && "bg-success",
                dot === position && "bg-foreground",
              )}
            />
          ))}
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {position} of {QUESTIONS}
        </span>
        <Badge variant={position === QUESTIONS ? "info" : "neutral"}>{layer}</Badge>
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-base font-semibold text-balance text-foreground">{title}</p>
        <p className="text-sm text-muted-foreground">{hint}</p>
      </div>
      {children}
      <div className="sticky bottom-0 z-10 -mx-4 -mb-4 flex flex-wrap items-center gap-2 rounded-b-2xl bg-card px-4 pt-2 pb-4">
        {footer}
      </div>
    </section>
  );
}

function TypeQuestion({
  planner,
  state,
  catalog,
  trial,
}: {
  planner: TalentPlanner;
  state: TalentPlannerState;
  catalog: readonly TalentTaskType[];
  trial: PlannerTrialOffer;
}): ReactElement {
  const suggested = state.suggestedTypeId ?? state.typeId ?? "";
  // The pick stays on screen: a type chosen in "Something else" takes the third place.
  const base = talentPlannerTypeOptions(suggested, catalog);
  const picked = catalog.find((type) => type.id === state.typeId);
  const options = picked && !base.includes(picked) ? [...base.slice(0, 2), picked] : base;
  return (
    <QuestionCard
      position={1}
      layer="Task type"
      title="Is this the right kind of task?"
      hint={
        state.suggested
          ? "We picked it from your request. It decides which talents see your task."
          : "We could not tell from your request. Pick the closest one; it decides which talents see your task."
      }
      footer={
        <>
          <Button type="button" variant="outline" onClick={planner.cancel}>
            Back
          </Button>
          <Button type="button" className="ml-auto" disabled={!state.typeId} onClick={planner.toDescription}>
            Next
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        {options.map((type, index) => {
          const selected = type.id === state.typeId;
          return (
            <Button
              key={type.id}
              type="button"
              // The pick reads as chosen: a ring, since the outline variant's own border wins over overrides.
              variant={selected ? "secondary" : "outline"}
              aria-pressed={selected}
              onClick={() => planner.chooseType(type.id)}
              className={cn(
                "h-auto! justify-start gap-3! py-2 text-left whitespace-normal",
                selected && "ring-1 ring-foreground",
              )}
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border font-mono text-xs text-muted-foreground">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1">{talentTaskTypeLabel(type)}</span>
              {plannerPurchaseHint(trial, type) ? (
                <span className="shrink-0 text-xs text-muted-foreground">{plannerPurchaseHint(trial, type)}</span>
              ) : null}
              {state.suggested && type.id === state.suggestedTypeId ? <Badge variant="success">Suggested</Badge> : null}
            </Button>
          );
        })}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span className="text-sm text-muted-foreground">Something else</span>
          <Select value={state.typeId ?? ""} onValueChange={planner.chooseType}>
            <SelectTrigger size="sm" aria-label="Something else" className="min-w-0 max-w-64">
              <SelectValue placeholder="Choose a task type" />
            </SelectTrigger>
            <SelectContent>
              {catalog.map((type) => (
                <SelectItem key={type.id} value={type.id}>
                  {talentTaskTypeLabel(type)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </QuestionCard>
  );
}

function DescriptionQuestion({
  planner,
  state,
  talentName,
  typeLabel,
  purchase,
  files,
  sending,
  onAddFiles,
  onSend,
}: {
  planner: TalentPlanner;
  state: TalentPlannerState;
  /** The composer's preferred talent, by first name; null for the regular matching. */
  talentName: string | null;
  typeLabel: string;
  /**
   * A client with no plan (#4973): the trial (and its price) or the plan this type needs. A client with no
   * free slot (#5177): the upgrade, beside Save task. Null to send now.
   */
  purchase: PlannerPurchaseAction | null;
  files: readonly { id: string; name: string }[];
  sending: boolean;
  onAddFiles: () => void;
  onSend: (next: PlannerSendNext) => void;
}): ReactElement {
  const empty = state.description.trim().length === 0;
  const primary = purchase ?? { label: talentName ? `Send to ${talentName}` : "Send to matching", next: null };
  return (
    <QuestionCard
      position={2}
      layer={`${typeLabel} playbook`}
      title="Check the description your talent will read"
      hint={`We started it from your request and the ${typeLabel.toLowerCase()} template. Fill the blanks you know; leave the rest.`}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={sending}
            onClick={planner.typePinned ? planner.cancel : planner.backToType}
          >
            Back
          </Button>
          {purchase?.next == null ? null : (
            <Button
              type="button"
              variant="outline"
              className="ml-auto"
              disabled={sending || empty}
              onClick={() => onSend(null)}
            >
              {purchase.save}
            </Button>
          )}
          <Button
            type="button"
            // Beside Save on a phone, a purchase label takes its own row instead of being cut off.
            className={cn(
              "min-w-0 shrink overflow-hidden",
              purchase?.next == null && "ml-auto",
              purchase?.next != null && "phone:basis-full",
            )}
            disabled={sending || empty}
            onClick={() => onSend(primary.next)}
          >
            <span className="min-w-0 truncate">{primary.label}</span>
            {sending ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : null}
          </Button>
        </>
      }
    >
      <Textarea
        aria-label="Task description"
        // The Marketplace takes a description of at most 50000 characters.
        maxLength={50_000}
        value={state.description}
        disabled={sending}
        onChange={(event) => planner.setDescription(event.target.value)}
        className="min-h-32 rounded-lg not-phone:min-h-48 border border-border px-3 py-2 text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={sending} onClick={onAddFiles}>
          <Paperclip aria-hidden="true" className="size-3.5" />
          Add files
        </Button>
        {files.map((file) => (
          <Badge key={file.id} variant="neutral">
            {file.name}
          </Badge>
        ))}
      </div>
      <p className="text-xs break-words text-muted-foreground">
        {purchase !== null
          ? purchase.note
          : talentName
            ? `Goes to ${talentName} first. If ${talentName} can't take it within a few hours, we match the best available talent.`
            : "Goes to the best available match when you send it."}
      </p>
    </QuestionCard>
  );
}
