import { describe, expect, test } from "bun:test";
import type { BriefPlan, BriefQuestion, BriefSite } from "../../api/brief-planner";
import {
  briefFacts,
  briefHoldsComposer,
  briefHoldsTurn,
  briefLines,
  briefTakesComposer,
  buildRoundAnswers,
  cardKey,
  cardQuestions,
  currentRound,
  hasAnswer,
  ownSiteBehindSavedBrand,
  plannedLine,
  plannerFailed,
  planSummary,
  remixOpeningLine,
  roundAnswersFromCard,
  savedSelections,
  siteLabel,
  siteName,
  siteSummary,
  unresolvedSites,
} from "./plan";

function plan(status: BriefPlan["status"], rounds: BriefPlan["rounds"] = []): BriefPlan {
  return {
    taskId: "task-1",
    status,
    prompt: "A landing page for a bakery",
    modelId: null,
    deliverable: "landing_page",
    templateTitle: null,
    summary: null,
    outcome: status === "built" ? "build" : null,
    brand: null,
    plannerError: null,
    buildMessageId: status === "built" ? "message-1" : null,
    maxRounds: 3,
    rounds,
    createdAt: "2026-11-03T09:00:00.000Z",
    updatedAt: "2026-11-03T09:00:00.000Z",
  };
}

const goalQuestion = {
  id: "q1",
  topic: "goal",
  header: "Main goal",
  text: "What should the page do?",
  kind: "choice" as const,
  options: [
    { id: "sell", label: "Sell something" },
    { id: "leads", label: "Collect leads" },
  ],
  allowOther: true,
};

const answeredRound = {
  questions: [goalQuestion],
  answers: [{ questionId: "q1", optionIds: ["sell"] }],
  askedAt: "a",
  answeredAt: "b",
};

test("answering a round shows the next round", () => {
  const second = plan("planning", [
    answeredRound,
    { questions: [goalQuestion], answers: [], askedAt: "c", answeredAt: null },
  ]);
  expect(currentRound(second)?.askedAt).toBe("c");
});

test("the ready bar summarises the answers", () => {
  expect(planSummary(plan("ready", [answeredRound]))).toBe("Main goal: Sell something");
});

test("the answers of a round carry the picked option and the typed answer", () => {
  const answers = buildRoundAnswers([goalQuestion], { q1: { optionIds: ["sell"], text: "and a signup" } });
  expect(answers).toEqual([{ questionId: "q1", optionIds: ["sell"], text: "and a signup" }]);
  expect(buildRoundAnswers([goalQuestion], {})).toEqual([]);
});

test("the built brief reads as one line per answered question", () => {
  expect(briefLines(plan("built", [answeredRound]).rounds)).toEqual([
    { key: "0:q1", header: "Main goal", answer: "Sell something" },
  ]);
  // A topic asked again in a later round keeps its own key.
  expect(briefLines([answeredRound, answeredRound]).map((line) => line.key)).toEqual(["0:q1", "1:q1"]);
});

test("the composer stays closed only while a build is on its way or the plan loads, and a failed load opens it", () => {
  expect(briefHoldsComposer({ plan: null, loading: false })).toBe(false);
  expect(briefHoldsComposer({ plan: null, loading: true })).toBe(true);
  // Planning and ready keep it open: it answers the brief (#4468).
  expect(briefHoldsComposer({ plan: plan("planning"), loading: false })).toBe(false);
  expect(briefHoldsComposer({ plan: plan("ready"), loading: false })).toBe(false);
  expect(briefHoldsComposer({ plan: plan("building"), loading: false })).toBe(true);
  expect(briefHoldsComposer({ plan: plan("built"), loading: false })).toBe(false);
});

// The composer contract the replaced brief UI relied on (#4468, #4710): while a brief is open the
// composer never sends an agent turn. A turn sent beside an open brief would make its build refuse.
test("while a brief is open the composer takes a note for the build, never a turn; building holds it; built frees it", () => {
  // Planning: the card stands in for the composer, and after Skip questions the composer is back — still notes.
  expect(briefTakesComposer(plan("planning"))).toBe(true);
  expect(briefTakesComposer(plan("ready"))).toBe(true);
  expect(briefHoldsComposer({ plan: plan("building"), loading: false })).toBe(true);
  expect(briefTakesComposer(plan("building"))).toBe(false);
  // Once built, or with no brief at all, the composer sends ordinary turns.
  expect(briefTakesComposer(plan("built"))).toBe(false);
  expect(briefTakesComposer(null)).toBe(false);
});

const goal: BriefQuestion = {
  id: "q1",
  topic: "goal",
  header: "Goal",
  text: "What should the page do?",
  kind: "choice",
  options: [{ id: "sell", label: "Sell something" }],
  allowOther: true,
};
const audience: BriefQuestion = {
  id: "q2",
  topic: "audience",
  header: "Audience",
  text: "Who is it for?",
  kind: "text",
  options: [],
  allowOther: true,
};

test("a chip toggled off sends no empty answer", () => {
  expect(buildRoundAnswers([goal], { q1: {} })).toEqual([]);
  expect(buildRoundAnswers([goal], { q1: { optionIds: [], text: "  " } })).toEqual([]);
});

test("an answer counts when it picked an option or wrote something", () => {
  expect(hasAnswer(undefined)).toBe(false);
  expect(hasAnswer({ optionIds: [] })).toBe(false);
  expect(hasAnswer({ text: "  " })).toBe(false);
  expect(hasAnswer({ optionIds: ["sell"] })).toBe(true);
});

const decision = {
  outcome: "questions" as const,
  taskType: "landing_page",
  taskTypeLabel: "Landing page",
  latencyMs: 1_940,
  questionsAsked: 2,
  planSteps: ["Write it"],
};

test("the card asks the open round while planning, and every round when the brief is adjusted", () => {
  const second = { questions: [audience], answers: [], askedAt: "c", answeredAt: null };
  const planning = plan("planning", [answeredRound, second]);
  expect(cardQuestions(planning, "planning").map((item) => [item.round, item.question.id])).toEqual([[2, "q2"]]);
  expect(cardQuestions(planning, "adjust").map((item) => [item.round, item.question.id])).toEqual([
    [1, "q1"],
    [2, "q2"],
  ]);
  // Adjust reopens the saved answers, keyed per round, and sends them back per round.
  const saved = savedSelections(planning);
  expect(saved).toEqual({ "1:q1": { optionIds: ["sell"] } });
  expect(roundAnswersFromCard(cardQuestions(planning, "adjust"), saved, 1)).toEqual([
    { questionId: "q1", optionIds: ["sell"] },
  ]);
});

test("a round answered before the person left reopens with its answers, and sends them again as they were", () => {
  // The answers were saved, the follow-up never came back: the plan is still on round 1.
  const left = plan("planning", [answeredRound]);
  const items = cardQuestions(left, "planning");
  const initial = savedSelections(left);
  expect(items.map((item) => initial[cardKey(item)])).toEqual([{ optionIds: ["sell"] }]);
  expect(roundAnswersFromCard(items, initial, 1)).toEqual([{ questionId: "q1", optionIds: ["sell"] }]);
});

test("the planning line and the brief read the planner's decision", () => {
  expect(plannedLine(decision)).toEqual({ seconds: "1.9s", questions: "2 questions", taskType: "Landing page" });
  expect(plannedLine({ ...decision, questionsAsked: 0 }).questions).toBe("no questions");
  expect(briefFacts({ ...plan("ready", [answeredRound]), planner: decision })).toEqual([
    { key: "deliverable", label: "Deliverable", value: "Landing page" },
    { key: "0:q1", label: "Main goal", value: "Sell something" },
  ]);
});

test("a Ready plan carrying a failure is the failure state", () => {
  expect(plannerFailed({ ...plan("ready"), plannerFailure: "provider_error" })).toBe(true);
  expect(plannerFailed(plan("ready"))).toBe(false);
  expect(plannerFailed(null)).toBe(false);
});

function site(url: string, intent: BriefSite["intent"], chosen = false): BriefSite {
  return { url, intent, chosen, source: { kind: "answer", round: 1, questionId: "q1", topic: "goal" } };
}

function withSites(status: BriefPlan["status"], sites: BriefSite[], brandStatus: "idle" | "saved" = "idle"): BriefPlan {
  return {
    ...plan(status),
    brand: {
      status: brandStatus,
      reason: null,
      facts: brandStatus === "saved" ? { name: "Roastery", logoUrl: null, colors: [], tagline: null } : null,
      sites,
      lookupUrl: null,
    },
  };
}

test("a site nobody settled is asked about inline, both of two own-site candidates included", () => {
  const sites = [
    site("https://a.example/", "unknown"),
    site("https://b.example/", "unknown"),
    site("https://liked.example/", "reference"),
    site("https://settled.example/", "unknown", true),
  ];
  expect(unresolvedSites(withSites("planning", sites)).map((entry) => entry.url)).toEqual([
    "https://a.example/",
    "https://b.example/",
  ]);
  // Once the build is out, nothing is asked any more.
  expect(unresolvedSites(withSites("building", sites))).toEqual([]);
});

test("an own site behind the team's saved brand is named, so the saved brand visibly stays active", () => {
  expect(ownSiteBehindSavedBrand(withSites("planning", [site("https://new.example/", "own")], "saved"))).toBe(
    "https://new.example/",
  );
  expect(ownSiteBehindSavedBrand(withSites("planning", [site("https://new.example/", "own")]))).toBeNull();
  expect(siteLabel("https://new.example/")).toBe("new.example");
});

test("a remix plan opens by naming the template; any other plan has no opening line", () => {
  expect(remixOpeningLine({ ...plan("planning"), deliverable: "remix", templateTitle: "Roastery landing" })).toBe(
    "You're remixing Roastery landing",
  );
  expect(remixOpeningLine(plan("planning"))).toBeNull();
});

test("a remix plan with no title, or a blank one, has no opening line", () => {
  expect(remixOpeningLine({ ...plan("planning"), deliverable: "remix", templateTitle: null })).toBeNull();
  expect(remixOpeningLine({ ...plan("planning"), deliverable: "remix", templateTitle: "   " })).toBeNull();
});

test("the about-the-business card starts from what a found or saved site says, and from nothing else (#4876)", () => {
  const brand = (status: "looking" | "found" | "saved", tagline: string | null): BriefPlan => ({
    ...plan("planning"),
    brand: {
      status,
      reason: null,
      facts: status === "looking" ? null : { name: "Sunny Side Farm", logoUrl: null, colors: [], tagline },
      sites: [],
      lookupUrl: null,
    },
  });
  expect(siteSummary(brand("found", " Free-range eggs, every Saturday. "))).toBe("Free-range eggs, every Saturday.");
  expect(siteSummary(brand("saved", "Family farm in Campinas."))).toBe("Family farm in Campinas.");
  expect(siteSummary(brand("found", null))).toBeNull();
  expect(siteSummary(brand("looking", null))).toBeNull();
  expect(siteSummary(plan("planning"))).toBeNull();
});

test("the name card starts from the name a lookup found; a saved brand or a lookup still running gives none", () => {
  const brand = (status: "looking" | "found" | "not_found" | "saved", name: string | null): BriefPlan => ({
    ...plan("planning"),
    brand: {
      status,
      reason: null,
      facts: name === null ? null : { name, logoUrl: null, colors: [], tagline: null },
      sites: [],
      lookupUrl: null,
    },
  });
  expect(siteName(brand("found", " Sunny Side Farm "))).toBe("Sunny Side Farm");
  expect(siteName(brand("saved", "Sunny Side Farm"))).toBeNull();
  expect(siteName(brand("looking", null))).toBeNull();
  expect(siteName(brand("not_found", null))).toBeNull();
  expect(siteName(plan("planning"))).toBeNull();
});

describe("the talent's read-only copy of the client's plan", () => {
  test("never takes the composer or holds the turn: the talent prompts the Agent", () => {
    const base = { status: "planning", readOnly: true } as unknown as Parameters<typeof briefTakesComposer>[0];
    expect(briefTakesComposer(base)).toBe(false);
    expect(briefHoldsTurn(base)).toBe(false);
    const own = { status: "planning", readOnly: false } as unknown as Parameters<typeof briefTakesComposer>[0];
    expect(briefTakesComposer(own)).toBe(true);
    expect(briefHoldsTurn(own)).toBe(true);
  });
});
