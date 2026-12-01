import { describe, expect, test } from "bun:test";
import type { HumanFinishField } from "@/api/human-task";
import { canSubmitFinish, finishFields, finishItems, withTalentName } from "../finish-form";

const field = (key: string, type: string, extra: Partial<HumanFinishField> = {}): HumanFinishField => ({
  key,
  type,
  label: key,
  required: false,
  nullable: false,
  min: null,
  max: null,
  placeholder: null,
  options: null,
  inverted: false,
  available: true,
  unavailableReason: null,
  ...extra,
});

// The Marketplace's form, in its order (StudioFinishForm::fields()).
const FORM: HumanFinishField[] = [
  field("stars", "stars", { label: "Quality", required: true, min: 1, max: 5 }),
  field("communication_stars", "stars", { label: "Communication", required: true, min: 1, max: 5 }),
  field("speed_stars", "stars", { label: "Speed", required: true, min: 1, max: 5 }),
  field("alignment_stars", "stars", { label: "Alignment", required: true, min: 1, max: 5 }),
  field("review", "text", { label: "How can we do better?", max: 16000 }),
  field("is_only_to_manager", "toggle", { label: "Show to talent", required: true, inverted: true }),
  field("tip", "tip", {
    label: "How much would you like to tip {talent_name}?",
    nullable: true,
    available: false,
    unavailableReason: "Tipping is not available yet — finish the task without a tip.",
  }),
  field("would_like_to_work_again", "boolean", {
    options: [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ],
  }),
];
const fields = finishFields(FORM);
const ADA = { id: "4821", name: "Ada Lovelace", avatarUrl: null };
const GRACE = { id: "4822", name: "Grace Hopper", avatarUrl: null };
const FULL = { stars: 5, communication_stars: 4, speed_stars: 5, alignment_stars: 3 };

describe("finish form", () => {
  test("renders the Marketplace's fields in its order, and only those", () => {
    expect(fields.map((entry) => entry.key)).toEqual(FORM.map((entry) => entry.key));
    // A field the Marketplace stops sending disappears; a type the dialog has no control for is not shown.
    const trimmed = finishFields([...FORM.filter((entry) => entry.key !== "speed_stars"), field("mood", "emoji")]);
    expect(trimmed.map((entry) => entry.key)).not.toContain("speed_stars");
    expect(trimmed.map((entry) => entry.key)).not.toContain("mood");
    expect(withTalentName(FORM[6]?.label ?? "", ADA.name)).toBe("How much would you like to tip Ada Lovelace?");
  });

  test("a half-rated talent blocks finishing; an unrated one is left out; no ratings is a skip", () => {
    expect(canSubmitFinish([ADA, GRACE], fields, { [ADA.id]: { stars: 5 } })).toBe(false);
    expect(canSubmitFinish([ADA, GRACE], fields, { [ADA.id]: FULL })).toBe(true);
    expect(finishItems([ADA, GRACE], fields, { [ADA.id]: FULL }).map((row) => row.designer_id)).toEqual([ADA.id]);
    // A switch has a position before anyone touches it, so it alone does not start a rating.
    expect(finishItems([ADA, GRACE], fields, { [GRACE.id]: { is_only_to_manager: true } })).toEqual([]);
    expect(canSubmitFinish([ADA, GRACE], fields, {})).toBe(true);
  });

  test("sends the opposite of an inverted switch, omits unset fields, and never sends a tip", () => {
    const [shown] = finishItems([ADA], fields, { [ADA.id]: { ...FULL, is_only_to_manager: true, tip: 10 } });
    expect(shown).toEqual({ designer_id: ADA.id, ...FULL, is_only_to_manager: false });

    const [hidden] = finishItems([ADA], fields, {
      [ADA.id]: { ...FULL, review: "Great work.", would_like_to_work_again: false },
    });
    expect(hidden).toEqual({
      designer_id: ADA.id,
      ...FULL,
      review: "Great work.",
      is_only_to_manager: true,
      would_like_to_work_again: false,
    });
    // An empty review is not an answer: sending "" (or null) would be refused.
    const [blank] = finishItems([ADA], fields, { [ADA.id]: { ...FULL, review: "  " } });
    expect(blank).not.toHaveProperty("review");
  });
});
