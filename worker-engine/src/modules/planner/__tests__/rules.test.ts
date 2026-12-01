import { describe, expect, test } from "bun:test";
import { NO_NAME_OPTION } from "@/shared/types/brief-plan.ts";
import { type PlannerCatalog, topicHints } from "../domain/catalog.ts";
import {
  applyQuestionRules,
  type CandidateQuestion,
  MAX_QUESTIONS_PER_PLAN,
  normalizeHints,
  normalizeOptions,
  type QuestionContext,
  roundAsks,
  summaryFromPrompt,
  wordsCoverTopic,
} from "../domain/rules.ts";

/** A small catalog: one design task type, one remix, one remix-only topic. */
const CATALOG: PlannerCatalog = {
  topics: [
    { id: "website", header: "Website", kind: "url", answeredBy: [] },
    { id: "reference", header: "References", answeredBy: ["like stripe", "inspired by"] },
    { id: "sections", header: "Sections", answeredBy: ["hero", "pricing"] },
    { id: "changes", header: "Changes", answeredBy: [] },
    { id: "placement", header: "Placement", answeredBy: ["tiktok", "reels"] },
  ],
  taskTypes: [{ id: "landing_page", label: "Landing page", hints: ["website", "goal", "audience", "reference"] }],
  remix: { id: "remix", label: "Remix of a template", hints: ["website", "goal", "changes"] },
  remixOnlyTopics: ["changes"],
  noWebsiteTopics: ["personality"],
};

function context(overrides: Partial<QuestionContext> = {}): QuestionContext {
  return {
    catalog: CATALOG,
    words: "I need a landing page",
    hintTopics: CATALOG.taskTypes[0]?.hints ?? [],
    remix: false,
    answeredTopics: [],
    askedTopics: [],
    websiteKnown: false,
    designTask: true,
    ...overrides,
  };
}

function candidate(topic: string, options = ["First", "Second", "Third"], recommended = 0): CandidateQuestion {
  return { topic, header: topic, text: `About ${topic}?`, options, recommended };
}

const topics = (questions: Array<{ topic: string }>) => questions.map((question) => question.topic);

describe("no product limit, only a safety bound", () => {
  test("every question the model asks is kept: there is no cap of three per round", () => {
    const asked = applyQuestionRules(
      [candidate("goal"), candidate("audience"), candidate("tone"), candidate("content"), candidate("reference")],
      context(),
    );
    expect(asked).toHaveLength(5);
    expect(asked.map((question) => question.id)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
  });

  test(`a runaway model is stopped at ${MAX_QUESTIONS_PER_PLAN} questions per plan`, () => {
    const many = Array.from({ length: 20 }, (_, index) => `topic_${index}`);
    const catalog: PlannerCatalog = {
      ...CATALOG,
      topics: [...CATALOG.topics, ...many.map((id) => ({ id, header: id, answeredBy: [] }))],
    };
    const asked = applyQuestionRules(
      many.map((id) => candidate(id)),
      context({ catalog, hintTopics: many }),
    );
    expect(asked).toHaveLength(MAX_QUESTIONS_PER_PLAN);
  });

  test("the bound counts the questions earlier rounds already asked", () => {
    const earlier = Array.from({ length: MAX_QUESTIONS_PER_PLAN - 2 }, (_, index) => `earlier_${index}`);
    const asked = applyQuestionRules(
      [candidate("goal"), candidate("audience"), candidate("tone")],
      context({ askedTopics: earlier }),
    );
    expect(topics(asked)).toEqual(["goal", "audience"]);
    expect(applyQuestionRules([candidate("goal")], context({ askedTopics: [...earlier, "a", "b"] }))).toEqual([]);
  });

  test("one question per topic: a repeated topic is asked once", () => {
    expect(topics(applyQuestionRules([candidate("goal"), candidate("goal")], context()))).toEqual(["goal"]);
  });
});

describe("allowed topics", () => {
  test("a topic the model invents, or another task type's, is dropped", () => {
    expect(
      topics(applyQuestionRules([candidate("budget"), candidate("placement"), candidate("goal")], context())),
    ).toEqual(["goal"]);
  });

  test("with no design task type only base topics are asked", () => {
    expect(
      topics(applyQuestionRules([candidate("reference"), candidate("tone")], context({ hintTopics: [] }))),
    ).toEqual(["tone"]);
  });

  test("a basic the task type skips is never asked (a logo has no website yet)", () => {
    const asked = applyQuestionRules(
      [candidate("website", []), candidate("name", [])],
      context({ skippedBasics: ["website"] }),
    );
    expect(topics(asked)).toEqual(["name"]);
  });
});

describe("the client basics (#4876)", () => {
  test("only design work asks them: a request with no design task type never does, whatever the model proposes", () => {
    const asked = applyQuestionRules(
      [candidate("name", []), candidate("website", []), candidate("about_business", []), candidate("tone")],
      context({ hintTopics: [], designTask: false }),
    );
    expect(topics(asked)).toEqual(["tone"]);
  });

  test("hints keep a single one, never drop 'Other', and stop at the hint cap", () => {
    expect(normalizeHints(["  The occasion  "])).toEqual(["The occasion"]);
    expect(normalizeHints(["Other", "other", ""])).toEqual(["Other"]);
    expect(normalizeHints(["a", "b", "c", "d", "e", "f", "g"])).toHaveLength(6);
    const [about] = applyQuestionRules([candidate("about_business", ["Whose birthday it is"])], context());
    expect(about?.hints).toEqual(["Whose birthday it is"]);
  });

  test("asked first, in the order name, website, about the business; then must-ask; then the rest", () => {
    const asked = applyQuestionRules(
      [
        candidate("reference"),
        candidate("goal"),
        candidate("about_business", []),
        candidate("website", []),
        candidate("audience"),
        candidate("name", []),
      ],
      context({ mustAskTopics: ["goal"] }),
    );
    expect(topics(asked)).toEqual(["name", "website", "about_business", "goal", "reference", "audience"]);
    expect(asked.slice(0, 3).map((question) => question.layer)).toEqual(["base", "base", "base"]);
  });

  test("the name is a short text card whose one option is No name yet, whatever options the model wrote", () => {
    const [name] = applyQuestionRules([candidate("name", ["Acme", "Sunny Side"])], context());
    expect(name?.kind).toBe("text");
    expect(name?.options).toEqual([{ id: NO_NAME_OPTION.id, label: NO_NAME_OPTION.label }]);
    expect(name?.hints).toEqual([]);
  });

  test("about the business is an open text with the standard hints when the model gives none", () => {
    const [about] = applyQuestionRules([candidate("about_business", [])], context());
    expect(about?.kind).toBe("open_text");
    expect(about?.options).toEqual([]);
    expect(about?.hints).toEqual([...topicHints("about_business")]);
    expect(about?.hints).toContain("Where you serve or deliver");
  });

  test("personal work keeps the model's own hints about the idea or the occasion", () => {
    const [about] = applyQuestionRules(
      [candidate("about_business", ["Whose birthday it is", "The date and place", "The mood"])],
      context(),
    );
    expect(about?.hints).toEqual(["Whose birthday it is", "The date and place", "The mood"]);
  });

  test("the website is asked with no options: its card takes a typed address", () => {
    const [website] = applyQuestionRules([candidate("website", [])], context());
    expect(website?.kind).toBe("url");
    expect(website?.options).toEqual([]);
  });

  test("only a known brand answers the name, never a site alone; words that name the business answer it too", () => {
    expect(topics(applyQuestionRules([candidate("name", [])], context({ websiteKnown: true })))).toEqual(["name"]);
    expect(applyQuestionRules([candidate("name", [])], context({ websiteKnown: true, brandKnown: true }))).toEqual([]);
    expect(
      applyQuestionRules([candidate("name", [])], context({ words: "A logo for a bakery called Pão & Cia" })),
    ).toEqual([]);
  });

  test("a business the model says is undescribed gets the about card even when the model left it out", () => {
    const asked = applyQuestionRules(
      [
        candidate("name", []),
        candidate("website", []),
        candidate("goal"),
        candidate("audience"),
        candidate("sections"),
      ],
      context({ mustAskTopics: ["goal"], hintTopics: ["goal", "audience", "sections"], businessUndescribed: true }),
    );
    // Basics first; the added card takes the last nice-to-have's place, never the must-ask's.
    expect(topics(asked)).toEqual(["name", "website", "about_business", "goal", "audience"]);
    expect(asked[2]?.kind).toBe("open_text");
    expect(asked[2]?.hints.length).toBeGreaterThan(0);
  });

  test("the about card is not added twice, nor without the model's verdict", () => {
    const own = applyQuestionRules(
      [candidate("about_business", ["Whose birthday", "The date"]), candidate("goal")],
      context({ businessUndescribed: true }),
    );
    expect(topics(own)).toEqual(["about_business", "goal"]);
    expect(own[0]?.hints).toEqual(["Whose birthday", "The date"]);
    expect(topics(applyQuestionRules([candidate("goal")], context()))).toEqual(["goal"]);
  });

  for (const words of ["We are a bakery, I need a landing page", "Our business is a bakery, I need a landing page"]) {
    test(`"${words}": naming the kind of business never suppresses the about card`, () => {
      // The model left it out but says the business is undescribed: the rules add it.
      const added = applyQuestionRules(
        [candidate("goal")],
        context({ words, businessUndescribed: true, mustAskTopics: ["goal"] }),
      );
      expect(topics(added)).toEqual(["about_business", "goal"]);
      // The model proposed it itself: no marker drops it.
      const proposed = applyQuestionRules([candidate("about_business", []), candidate("goal")], context({ words }));
      expect(topics(proposed)).toEqual(["about_business", "goal"]);
    });
  }

  test("with only basics and must-asks, the added card gives nothing away", () => {
    const asked = applyQuestionRules(
      [candidate("name", []), candidate("goal")],
      context({ mustAskTopics: ["goal"], businessUndescribed: true }),
    );
    expect(topics(asked)).toEqual(["name", "about_business", "goal"]);
  });

  test("no words answer about the business by themselves: the model's verdict decides", () => {
    expect(wordsCoverTopic(CATALOG, "A landing page for my bakery", "about_business")).toBe(false);
    expect(wordsCoverTopic(CATALOG, "We are a bakery", "about_business")).toBe(false);
  });
});

describe("options", () => {
  test("2 to 5 options: more than five are cut to five", () => {
    expect(normalizeOptions(["a", "b", "c", "d", "e", "f", "g"], 0)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("fewer than two usable options drop the question", () => {
    expect(normalizeOptions(["only"], 0)).toBeNull();
    expect(normalizeOptions(["same", " Same ", ""], 0)).toBeNull();
    expect(applyQuestionRules([candidate("goal", ["Only one"])], context())).toEqual([]);
  });

  test("the recommended option comes first, even when the model put it last", () => {
    expect(normalizeOptions(["Formal", "Direct", "Friendly and short"], 2)).toEqual([
      "Friendly and short",
      "Formal",
      "Direct",
    ]);
  });

  test("the recommended option survives the cap of five", () => {
    expect(normalizeOptions(["a", "b", "c", "d", "e", "pick"], 5)).toEqual(["pick", "a", "b", "c", "d"]);
  });

  test("an 'Other' chip is dropped: the free answer is always there", () => {
    expect(normalizeOptions(["Formal", "Other", "Something else", "Direct"], 0)).toEqual(["Formal", "Direct"]);
  });

  test("a recommendation the options do not have keeps the model's order", () => {
    expect(normalizeOptions(["a", "b"], 9)).toEqual(["a", "b"]);
  });

  test("every question allows a free answer and carries ids the code assigns", () => {
    const [question] = applyQuestionRules([candidate("goal", ["Book a call", "Sign up"], 1)], context());
    expect(question?.options).toEqual([
      { id: "a", label: "Sign up" },
      { id: "b", label: "Book a call" },
    ]);
  });
});

describe("never ask what is already answered", () => {
  test("a topic the request answers is not asked (whole words only)", () => {
    expect(wordsCoverTopic(CATALOG, "A 15s TikTok for our launch", "placement")).toBe(true);
    expect(wordsCoverTopic(CATALOG, "Landing page for our claims platform", "goal")).toBe(false);
    const asked = applyQuestionRules(
      [candidate("goal"), candidate("sections")],
      context({ words: "A landing page with a hero and pricing, to collect leads" }),
    );
    expect(asked).toEqual([]);
  });

  test("a base topic answers with its own markers; the playbook's count only as the task type's hint", () => {
    const catalog = {
      ...CATALOG,
      topics: [...CATALOG.topics, { id: "content", header: "Content", answeredBy: ["text"] }],
    };
    const words = "Write the text of a cold email";
    expect(wordsCoverTopic(catalog, words, "content", false)).toBe(false);
    expect(wordsCoverTopic(catalog, words, "content", true)).toBe(true);
  });

  test("visual words do not answer the tone; words about the voice do", () => {
    expect(wordsCoverTopic(CATALOG, "A minimal, bold landing page for a warm bakery", "tone")).toBe(false);
    expect(wordsCoverTopic(CATALOG, "Keep a friendly tone", "tone")).toBe(true);
  });

  test("a topic answered or asked in an earlier round is never asked again", () => {
    const asked = applyQuestionRules(
      [candidate("goal"), candidate("audience"), candidate("tone")],
      context({ answeredTopics: ["goal"], askedTopics: ["goal", "audience"] }),
    );
    expect(topics(asked)).toEqual(["tone"]);
  });

  test("the website and the brand are not asked when the site or the brand is known", () => {
    expect(topics(applyQuestionRules([candidate("website")], context({ websiteKnown: false })))).toEqual(["website"]);
    expect(applyQuestionRules([candidate("website")], context({ websiteKnown: false }))[0]?.layer).toBe("base");
    expect(applyQuestionRules([candidate("website"), candidate("brand")], context({ websiteKnown: true }))).toEqual([]);
  });
});

describe("layers", () => {
  test("each question carries its layer; with no must-ask the model's own order stands", () => {
    const asked = applyQuestionRules([candidate("reference"), candidate("goal"), candidate("audience")], context());
    expect(asked.map((question) => [question.topic, question.layer])).toEqual([
      ["reference", "task_type"],
      ["goal", "base"],
      ["audience", "base"],
    ]);
  });

  test("what the deliverable must have is asked before what would only sharpen it, whatever the model's order", () => {
    const prioritized = context({ hintTopics: ["sections", "reference", "placement"], mustAskTopics: ["sections"] });
    const asked = applyQuestionRules([candidate("reference"), candidate("sections"), candidate("goal")], prioritized);
    expect(topics(asked)).toEqual(["sections", "reference", "goal"]);
    // Within one tier the model's own order stands.
    const sameTier = applyQuestionRules([candidate("placement"), candidate("reference")], prioritized);
    expect(topics(sameTier)).toEqual(["placement", "reference"]);
  });

  test("a request with no design task type keeps its base questions; nothing is task_type", () => {
    const asked = applyQuestionRules([candidate("content"), candidate("tone")], context({ hintTopics: [] }));
    expect(asked.map((question) => question.layer)).toEqual(["base", "base"]);
  });

  test("a remix asks only its own topics; any other request never asks a remix-only one", () => {
    const remix = context({ remix: true, hintTopics: CATALOG.remix.hints });
    expect(topics(applyQuestionRules([candidate("audience"), candidate("changes")], remix))).toEqual(["changes"]);
    expect(applyQuestionRules([candidate("changes")], context())).toEqual([]);
  });
});

describe("complete goes straight to build", () => {
  test("a complete reply asks nothing, even if it listed a question", () => {
    expect(roundAsks(true, applyQuestionRules([candidate("goal")], context()))).toBe(false);
  });

  test("an incomplete reply whose questions were all filtered out asks nothing either", () => {
    expect(roundAsks(false, [])).toBe(false);
  });

  test("an incomplete reply with a question left asks it", () => {
    expect(roundAsks(false, applyQuestionRules([candidate("goal")], context()))).toBe(true);
  });
});

test("a fallback summary is the request itself, bounded", () => {
  expect(summaryFromPrompt("  A   landing page ")).toBe("A landing page");
  expect(summaryFromPrompt("x".repeat(700)).length).toBe(600);
});

describe("Pick for me (#4879)", () => {
  const context: QuestionContext = {
    catalog: {
      topics: [{ id: "colors", header: "Colours", answeredBy: [] }],
      taskTypes: [],
      remix: { id: "remix", label: "Remix", hints: [] },
      remixOnlyTopics: [],
      noWebsiteTopics: [],
    },
    words: "A logo",
    hintTopics: ["colors"],
    remix: false,
    answeredTopics: [],
    askedTopics: [],
    websiteKnown: false,
  };
  const PALETTE = "Pick for me: sage #9CAF88, cream #F5F0E1";
  const labels = (options: string[], recommended: number) =>
    applyQuestionRules(
      [{ topic: "colors", header: "Colours", text: "Any colours?", options, recommended }],
      context,
    )[0]?.options.map((option) => option.label);

  test("a later palette is dropped: the card offers the studio's palette once", () => {
    expect(labels([PALETTE, "Pick for me: forest #2F5D50, amber #C8873B", "Black and white"], 1)).toEqual([
      PALETTE,
      "Black and white",
    ]);
  });

  for (const recommended of [1, 2]) {
    test(`a recommendation on another option (index ${recommended}) never moves the palette out of first place`, () => {
      expect(labels([PALETTE, "Warm and earthy", "Black and white"], recommended)).toEqual([
        PALETTE,
        "Warm and earthy",
        "Black and white",
      ]);
    });
  }

  test("a palette the model wrote later moves to the front", () => {
    expect(labels(["Warm and earthy", PALETTE, "Black and white"], 0)).toEqual([
      PALETTE,
      "Warm and earthy",
      "Black and white",
    ]);
  });

  test("a malformed palette is dropped: no colours that parse, or a hex without #", () => {
    expect(labels(["Pick for me: whatever fits", "Warm and earthy", "Black and white"], 0)).toEqual([
      "Warm and earthy",
      "Black and white",
    ]);
    expect(labels(["Pick for me: sage 9CAF88, cream F5F0E1", "Warm and earthy", "Black and white"], 0)).toEqual([
      "Warm and earthy",
      "Black and white",
    ]);
  });

  test("a palette-only colours card survives with its one option (the card always takes typed colours)", () => {
    expect(labels([PALETTE], 0)).toEqual([PALETTE]);
    // Nothing is added that would travel to the build as an answer.
    expect(labels([PALETTE, "Pick for me: forest #2F5D50"], 0)).toEqual([PALETTE]);
  });

  test("only a palette may stand alone: one plain option is still not a choice", () => {
    expect(labels(["Warm and earthy"], 0)).toBeUndefined();
    expect(labels(["Pick for me: anything"], 0)).toBeUndefined();
  });

  test("on any card but the colours card a Pick for me option is dropped", () => {
    const tone = applyQuestionRules(
      [
        {
          topic: "tone",
          header: "Tone",
          text: "How should it sound?",
          options: [PALETTE, "Friendly", "Formal"],
          recommended: 2,
        },
      ],
      { ...context, hintTopics: [] },
    )[0];
    expect(tone?.options.map((option) => option.label)).toEqual(["Formal", "Friendly"]);
  });

  test("a card with no palette keeps the model's recommendation first", () => {
    expect(labels(["Warm and earthy", "Black and white", "Bright"], 2)).toEqual([
      "Bright",
      "Warm and earthy",
      "Black and white",
    ]);
  });
});
