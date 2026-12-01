import { type ReactElement, useState } from "react";
import { Badge, Button, cn, Input, Textarea } from "@/components/ui";
import { pickedPalette, textSwatches } from "@/lib/brief-planner/brand";
import { type BriefSelection, type CardQuestion, cardKey, hasAnswer } from "@/lib/brief-planner/plan";
import { ColorSwatches } from "./ColorSwatches";
import { BRIEF_COPY } from "./copy";

/**
 * The question card (#4710), in place of the composer: one question at a time,
 * with step dots and "N of M", the layer that asked it (base, or the design
 * task type's playbook), the recommended option first, the person's own answer,
 * Back, and Next / See the brief. Skip questions is always there. Back keeps
 * every answer: they live here until See the brief sends them.
 *
 * A URL question keeps its URL card: its own answer is a link, and the website
 * question offers "I don't have a website yet". The client basics (#4876): the
 * name is a short text with "No name yet"; about the business is a large text
 * box with hint prompts underneath, which starts from what the client's site
 * says (`siteSummary`) when a brand was read, and asks "Anything to add?";
 * the name field starts from the name a lookup found (`siteName`).
 */
export function PlannerQuestionCard({
  items,
  initial,
  taskTypeLabel,
  busy,
  siteSummary = null,
  siteName = null,
  onDone,
  onSkip,
}: {
  items: CardQuestion[];
  /** Answers already saved: Adjust answers, or a round answered before a reload, reopens them as they were. */
  initial: Record<string, BriefSelection>;
  taskTypeLabel: string | null;
  busy: boolean;
  /** What the client's site says about the business, when a brand was read: the open text starts from it. */
  siteSummary?: string | null;
  /** The name the lookup read from the client's site: the name field starts from it. */
  siteName?: string | null;
  /** See the brief: every answer, keyed per question (`cardKey`). */
  onDone: (selections: Record<string, BriefSelection>) => void;
  onSkip: () => void;
}): ReactElement | null {
  const [index, setIndex] = useState(0);
  const [selections, setSelections] = useState<Record<string, BriefSelection>>(initial);
  const [draft, setDraft] = useState<string | null>(null);
  const item = items[Math.min(index, items.length - 1)];
  if (!item) return null;
  const key = cardKey(item);
  const { question } = item;
  const selection = selections[key];
  const last = index >= items.length - 1;
  const isUrl = question.kind === "url";
  const isOpenText = question.kind === "open_text";
  const isName = question.kind === "text";
  // A choice recommends its first option; the name's "No name yet" is no recommendation.
  const recommends = question.kind === "choice" || isUrl;
  const prefilled = isOpenText && !selection && siteSummary ? siteSummary : null;
  const prefilledName = isName && question.topic === "name" && !selection && siteName ? siteName : null;
  const ownText = draft ?? (selection?.optionIds?.length ? "" : (selection?.text ?? prefilled ?? prefilledName ?? ""));
  const ownLabel = isUrl ? BRIEF_COPY.ownLink : isName ? BRIEF_COPY.ownName : BRIEF_COPY.ownAnswer;

  function choose(next: BriefSelection): void {
    const updated = { ...selections, [key]: next };
    setSelections(updated);
    setDraft(null);
    if (last) onDone(updated);
    else setIndex(index + 1);
  }

  // The person's own answer: a link, a name, or words of their own. The name asks for it first.
  const ownAnswer = isOpenText ? null : (
    <form
      className="flex items-center gap-2 rounded-lg border border-dashed border-border py-1 pr-1 pl-3"
      onSubmit={(event) => {
        event.preventDefault();
        const text = ownText.trim();
        if (text) choose({ text });
      }}
    >
      <Input
        aria-label={ownLabel}
        placeholder={ownLabel}
        inputMode={isUrl ? "url" : "text"}
        value={ownText}
        disabled={busy}
        onChange={(event) => setDraft(event.target.value)}
        className="h-8 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
      />
      <Button type="submit" variant="outline" size="sm" disabled={busy || !ownText.trim()}>
        {BRIEF_COPY.useAnswer}
      </Button>
    </form>
  );

  return (
    <section
      aria-label={BRIEF_COPY.ofTotal(index + 1, items.length)}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1" aria-hidden="true">
          {items.map((entry, position) => (
            <span
              key={cardKey(entry)}
              className={cn(
                "h-1 w-5 rounded-full bg-border",
                position < index && "bg-success",
                position === index && "bg-foreground",
              )}
            />
          ))}
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {BRIEF_COPY.ofTotal(index + 1, items.length)}
        </span>
        <Badge variant={question.layer === "task_type" ? "info" : "neutral"}>
          {question.layer === "task_type" && taskTypeLabel
            ? BRIEF_COPY.playbookLayer(taskTypeLabel)
            : BRIEF_COPY.baseLayer}
        </Badge>
        <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={busy} onClick={onSkip}>
          {BRIEF_COPY.skipQuestions}
        </Button>
      </div>

      <p className="text-base font-semibold text-balance text-foreground">
        {prefilled ? BRIEF_COPY.anythingToAdd : question.text}
      </p>

      {isOpenText ? (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={question.text}
            placeholder={BRIEF_COPY.aboutPlaceholder}
            value={ownText}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            className="min-h-28 rounded-lg border border-border px-3 py-2 text-sm"
          />
          {question.hints.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{BRIEF_COPY.aboutHints}</span>
              <ul className="flex flex-wrap gap-1.5">
                {question.hints.map((hint) => (
                  <li key={hint}>
                    <Badge variant="neutral">{hint}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {isName ? ownAnswer : null}

      <div className="flex flex-col gap-1.5 empty:hidden">
        {question.options.map((option, position) => {
          const selected = selection?.optionIds?.includes(option.id) === true;
          return (
            <Button
              key={option.id}
              type="button"
              variant="outline"
              aria-pressed={selected}
              disabled={busy}
              onClick={() => choose({ optionIds: [option.id] })}
              className={cn(
                "h-auto! justify-start gap-3! py-2 text-left whitespace-normal",
                selected && "border-foreground bg-muted",
              )}
            >
              {recommends ? (
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border font-mono text-xs text-muted-foreground">
                  {position + 1}
                </span>
              ) : null}
              <OptionLabel label={option.label} palette={question.topic === "colors" && position === 0} />
              {position === 0 && recommends ? <Badge variant="success">{BRIEF_COPY.recommended}</Badge> : null}
            </Button>
          );
        })}
        {question.topic === "website" ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            className="h-auto! justify-start py-2 text-left whitespace-normal"
            onClick={() => choose({ text: BRIEF_COPY.noWebsiteYet })}
          >
            {BRIEF_COPY.noWebsiteYet}
          </Button>
        ) : null}
      </div>

      {isName ? null : ownAnswer}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy || index === 0}
          onClick={() => {
            setDraft(null);
            setIndex(index - 1);
          }}
        >
          {BRIEF_COPY.back}
        </Button>
        <Button
          type="button"
          className="ml-auto"
          disabled={busy || (!ownText.trim() && !hasAnswer(selection))}
          onClick={() => {
            // An open text's box, or a name the site gave, is the answer itself.
            if (isOpenText || prefilledName) {
              choose({ text: ownText.trim() });
              return;
            }
            // Words typed in this visit (and not sent with Use) join the answer; a chip already chosen stays.
            const typed = draft?.trim();
            if (typed) {
              choose(selection?.optionIds?.length ? { optionIds: selection.optionIds, text: typed } : { text: typed });
              return;
            }
            setDraft(null);
            if (last) onDone(selections);
            else setIndex(index + 1);
          }}
        >
          {last ? BRIEF_COPY.seeBrief : BRIEF_COPY.next}
        </Button>
      </div>
    </section>
  );
}

/**
 * An option's words, with the colours it names as swatches. The planner's own
 * palette (a colours card's first option, #4879) reads as its colours' names,
 * not the raw hex codes.
 */
function OptionLabel({ label, palette }: { label: string; palette: boolean }): ReactElement {
  const picked = palette ? pickedPalette(label) : [];
  const text =
    picked.length > 0
      ? `${label.slice(0, label.indexOf(":"))}: ${picked.map((color) => color.name).join(", ")}`
      : label;
  const colors = picked.length > 0 ? picked.map((color) => color.hex) : textSwatches(label);
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span>{text}</span>
      <ColorSwatches colors={colors} label={BRIEF_COPY.proposedColors} size="sm" />
    </span>
  );
}
