/**
 * The Trends submission draft the user confirms: its limits, its hash, and the
 * card text that shows it. Pure, so the confirmation binding is testable alone.
 *
 * The hash is what ties a confirmation to one exact draft: the tool stamps it
 * into the question's server-owned `tool_use_id`, and the confirmed call must
 * present a draft with the same hash.
 */

import { createHash } from "node:crypto";

/**
 * The tool's names live here, import-free like the draft, so the agent loop can
 * recognize a Trends confirmation card without pulling in the submission path.
 */
export const SOMIC_TRENDS_MCP_SERVER = "trends";
export const TRENDS_SUBMIT_TOOL_NAME = "submit_project";
export const SOMIC_TRENDS_SUBMIT_TOOL = `mcp__${SOMIC_TRENDS_MCP_SERVER}__${TRENDS_SUBMIT_TOOL_NAME}`;

export interface TrendsSubmitDraft {
  title: string;
  description: string;
  category: string;
  tags: readonly string[];
  /** Project file whose preview link is submitted, e.g. `index.html`. */
  file: string;
}

export const TRENDS_TITLE_MAX = 80;
export const TRENDS_DESCRIPTION_MAX = 500;
export const TRENDS_TAGS_MAX = 5;
export const TRENDS_TAG_MAX = 24;
export const TRENDS_FILE_MAX = 120;
/** Longest category label the card shows; the hash always covers the full slug. */
const CATEGORY_LABEL_SHOWN_MAX = 40;

/**
 * Marks a question this tool created. SDK tool-use ids look like `toolu_…` and
 * `ask_user_question` stores only those (or null), so no agent-authored card
 * can carry this prefix.
 */
export const TRENDS_SUBMIT_CONFIRMATION_PREFIX = "trends-submit:";

export const TRENDS_CONFIRM_OPTION_IDS = { submit: "submit", change: "change" } as const;

/** sha256 over the draft's fields in a fixed order; the first 16 hex chars. */
export function trendsDraftHash(draft: TrendsSubmitDraft): string {
  const canonical = JSON.stringify([draft.title, draft.description, draft.category, [...draft.tags], draft.file]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function trendsSubmitConfirmationId(draft: TrendsSubmitDraft): string {
  return `${TRENDS_SUBMIT_CONFIRMATION_PREFIX}${trendsDraftHash(draft)}`;
}

/** What the confirmation card says: the plain consequence, then the exact draft. */
export function trendsConfirmationQuestion(draft: TrendsSubmitDraft, categoryLabel: string): string {
  const label =
    categoryLabel.length > CATEGORY_LABEL_SHOWN_MAX
      ? `${categoryLabel.slice(0, CATEGORY_LABEL_SHOWN_MAX - 1)}…`
      : categoryLabel;
  // The consequence comes first, before any agent-written text that could imitate it.
  const lines = [
    `This sends a copy of ${draft.file} to Trends for admin review; the page's own sharing does not change.`,
    "",
    `Title: ${draft.title}`,
    `Category: ${label}`,
  ];
  if (draft.tags.length > 0) lines.push(`Tags: ${draft.tags.join(", ")}`);
  if (draft.description) lines.push("", draft.description);
  return lines.join("\n");
}
