/**
 * The planner's guide files (#4877), read once when the module loads.
 *
 * The intelligence of a persona lives in its guide (`../guides/*.md`), not in
 * code: improving the planner means editing a guide and measuring it with the
 * eval set (`scripts/planner-eval.ts`). `basics.md` is the client discovery
 * every persona shares; each persona has one guide of its own. All of them go
 * into the fixed system prompt, so the prompt is the same for every request.
 */

import { readFileSync } from "node:fs";
import { PLANNER_PERSONAS, type PlannerPersona } from "../domain/personas.ts";

/** The shared client basics' file. */
export const BASICS_GUIDE_FILE = "basics.md";

/** Each persona's guide file. */
export const PERSONA_GUIDE_FILES: Readonly<Record<PlannerPersona, string>> = {
  web_ui_designer: "web-ui-designer.md",
  brand_designer: "brand-designer.md",
  graphic_designer: "graphic-designer.md",
  illustrator: "illustrator.md",
  motion_designer: "motion-designer.md",
  no_code_developer: "no-code-developer.md",
  copywriter: "copywriter.md",
  generalist: "generalist.md",
};

/** About 1.5k tokens at roughly four characters a token: each guide stays under it, so the prompt stays fast. */
export const MAX_GUIDE_CHARS = 6_000;

export interface PlannerGuides {
  basics: string;
  personas: Readonly<Record<PlannerPersona, string>>;
}

/**
 * Reads every guide through `read` (a file name in, its text out), trimmed.
 * Throws when one is missing, empty or over its budget: a planner without its
 * guides would ask blind, and an overlong one slows every call, so the worker
 * must not start that way (the tests load the shipped guides first).
 */
export function loadPlannerGuides(read: (file: string) => string): PlannerGuides {
  const guide = (file: string): string => {
    const text = read(file).trim();
    if (!text) throw new Error(`planner guide ${file} is empty`);
    if (text.length > MAX_GUIDE_CHARS) throw new Error(`planner guide ${file} is over ${MAX_GUIDE_CHARS} characters`);
    return text;
  };
  const personas = Object.fromEntries(
    PLANNER_PERSONAS.map((persona) => [persona, guide(PERSONA_GUIDE_FILES[persona])]),
  ) as Record<PlannerPersona, string>;
  return { basics: guide(BASICS_GUIDE_FILE), personas };
}

/** The guides as shipped in `../guides/`. */
function readGuideFile(file: string): string {
  return readFileSync(new URL(`../guides/${file}`, import.meta.url), "utf8");
}

export const PLANNER_GUIDES: PlannerGuides = loadPlannerGuides(readGuideFile);
