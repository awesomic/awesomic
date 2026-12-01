import type { HumanFinishField, HumanFinishTalent } from "@/api/human-task";

/**
 * The field types the rating dialog renders. A field of any other type is not shown and never
 * sent: a new type needs its own control before a customer can answer it.
 */
export const FINISH_FIELD_TYPES = ["stars", "text", "toggle", "tip", "boolean"] as const;
export type FinishFieldType = (typeof FINISH_FIELD_TYPES)[number];
export type FinishField = HumanFinishField & { type: FinishFieldType };

/** What the customer set for one talent, keyed by field key. A toggle holds its switch position. */
export type TalentAnswers = Record<string, boolean | number | string>;

/** `{talent_name}` is the only token in the Marketplace's copy: the talent being rated. */
const TALENT_NAME_TOKEN = "{talent_name}";

export function finishFields(fields: readonly HumanFinishField[]): FinishField[] {
  return fields.filter((field): field is FinishField => (FINISH_FIELD_TYPES as readonly string[]).includes(field.type));
}

export function withTalentName(text: string, talentName: string): string {
  return text.replaceAll(TALENT_NAME_TOKEN, talentName);
}

/** A switch always has a position (off until the customer turns it on), so it is always answered. */
function answered(field: FinishField, value: TalentAnswers[string] | undefined): boolean {
  if (field.type === "toggle") return true;
  if (value === undefined) return false;
  return typeof value !== "string" || value.trim() !== "";
}

/**
 * Fields the customer can fill in. The tip is never one of them: tipping moves money, which this
 * dialog does not do, so the tip renders inert and nothing is sent for it.
 */
function fillable(field: FinishField): boolean {
  return field.available && field.type !== "tip";
}

/** The customer started rating this talent once they set anything a switch's default does not. */
export function talentStarted(fields: readonly FinishField[], answers: TalentAnswers): boolean {
  return fields.some((field) => fillable(field) && field.type !== "toggle" && answered(field, answers[field.key]));
}

/** Required fields still empty. `required` binds only inside a talent the customer started rating. */
export function missingRequired(fields: readonly FinishField[], answers: TalentAnswers): string[] {
  return fields
    .filter((field) => fillable(field) && field.required && !answered(field, answers[field.key]))
    .map((field) => field.key);
}

/** Finishing is allowed when every talent is either left unrated or fully rated. */
export function canSubmitFinish(
  talents: readonly HumanFinishTalent[],
  fields: readonly FinishField[],
  answersByTalent: Record<string, TalentAnswers>,
): boolean {
  return talents.every((talent) => {
    const answers = answersByTalent[talent.id] ?? {};
    return !talentStarted(fields, answers) || missingRequired(fields, answers).length === 0;
  });
}

/**
 * The finish body's rows: one per talent the customer rated, keyed by the form's own keys. An
 * unset field is omitted rather than sent as null (the Marketplace refuses null for most of them),
 * and an `inverted` switch sends the opposite of its position ("Show to talent" on stores
 * `is_only_to_manager: false`). Talents left unrated send no row; no rows at all is a skip.
 */
export function finishItems(
  talents: readonly HumanFinishTalent[],
  fields: readonly FinishField[],
  answersByTalent: Record<string, TalentAnswers>,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const talent of talents) {
    const answers = answersByTalent[talent.id] ?? {};
    if (!talentStarted(fields, answers)) continue;
    const row: Record<string, unknown> = { designer_id: talent.id };
    for (const field of fields) {
      if (!fillable(field)) continue;
      const value = answers[field.key];
      if (field.type === "toggle") {
        const on = value === true;
        row[field.key] = field.inverted ? !on : on;
      } else if (answered(field, value)) {
        row[field.key] = value;
      }
    }
    rows.push(row);
  }
  return rows;
}
