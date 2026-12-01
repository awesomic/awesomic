import { describe, expect, test } from "bun:test";
import { extractUrlMatches } from "@/agent/brief-planner/brand-lookup.ts";
import { composeBrief } from "@/agent/brief-planner/compose-brief.ts";
import type { PlanRoundInput } from "@/agent/brief-planner/planner.ts";
import {
  collectSites,
  emptyBrandState,
  normalizeSiteUrl,
  noteSites,
  planSites,
  resyncAnswerSites,
  selectSiteIntent,
} from "@/agent/brief-planner/site-intent.ts";
import type { BriefBrandState, BriefQuestion, BriefRound, BriefSite } from "@/shared/types/brief-plan.ts";
import { scriptedPlan } from "./scripted-planner.ts";

function question(id: string, topic: string): BriefQuestion {
  return { id, topic, header: topic, text: `About ${topic}?`, kind: "text", options: [], allowOther: true };
}

function round(entries: Array<{ id: string; topic: string; text: string }>): BriefRound {
  return {
    questions: entries.map((entry) => question(entry.id, entry.topic)),
    answers: Object.fromEntries(entries.map((entry) => [entry.id, { text: entry.text }])),
    askedAt: "2026-11-06T00:00:00.000Z",
    answeredAt: "2026-11-06T00:00:01.000Z",
  };
}

function intents(sites: BriefSite[]): Record<string, string> {
  return Object.fromEntries(sites.map((site) => [site.url, site.intent]));
}

describe("normalizeSiteUrl", () => {
  test("trims whitespace and trailing prose punctuation", () => {
    expect(normalizeSiteUrl("  https://example.com.  ")).toBe("https://example.com");
    expect(normalizeSiteUrl("https://example.com,")).toBe("https://example.com");
  });

  test("keeps meaningful paths and query parameters", () => {
    expect(normalizeSiteUrl("https://example.com/pricing/")).toBe("https://example.com/pricing");
    expect(normalizeSiteUrl("https://example.com/p?id=2")).toBe("https://example.com/p?id=2");
    expect(normalizeSiteUrl("https://example.com/a")).not.toBe(normalizeSiteUrl("https://example.com/b"));
  });

  test("makes the same site one identity: scheme-less, root slash, host case, fragment", () => {
    const keys = ["example.com", "https://example.com/", "HTTPS://Example.COM", "https://example.com/#top"].map((url) =>
      normalizeSiteUrl(url),
    );
    expect(new Set(keys)).toEqual(new Set(["https://example.com"]));
  });

  test("refuses what is not a web address: other schemes, credentials, junk", () => {
    expect(normalizeSiteUrl("ftp://example.com")).toBeNull();
    expect(normalizeSiteUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeSiteUrl("https://user:secret@example.com")).toBeNull();
    expect(normalizeSiteUrl("not a url")).toBeNull();
  });
});

describe("extractUrlMatches", () => {
  test("finds every URL, with and without a scheme, in order", () => {
    const matches = extractUrlMatches("ours is acme.com and I like https://stripe.com/docs, thanks");
    expect(matches.map((match) => match.url)).toEqual(["https://acme.com", "https://stripe.com/docs"]);
  });

  test("does not read an email address or a file name as a site", () => {
    expect(extractUrlMatches("mail me at jo@acme.com, logo.png attached")).toEqual([]);
  });
});

describe("collectSites: intent comes from what the client said", () => {
  test("an explicit ownership statement in the prompt is an own-brand candidate", () => {
    const sites = collectSites({ prompt: "Our website is https://acme.com, make a landing page", rounds: [] });
    expect(intents(sites)).toEqual({ "https://acme.com": "own" });
    expect(sites[0]?.source).toEqual({ kind: "prompt", round: null, questionId: null, topic: null });
  });

  test("a prompt with only a liked site is a reference, never the brand", () => {
    const sites = collectSites({ prompt: "A landing page. I like https://stripe.com", rounds: [] });
    expect(intents(sites)).toEqual({ "https://stripe.com": "reference" });
  });

  test("a bare URL in the prompt is ambiguous", () => {
    const sites = collectSites({ prompt: "A landing page for https://acme.com please", rounds: [] });
    expect(intents(sites)).toEqual({ "https://acme.com": "unknown" });
  });

  test("'I'd like a page for URL' does not read 'like' as a liked site", () => {
    const sites = collectSites({ prompt: "I'd like a landing page for https://acme.com", rounds: [] });
    expect(intents(sites)).toEqual({ "https://acme.com": "unknown" });
  });

  test("the website question's own answer is an own-brand candidate", () => {
    const sites = collectSites({
      prompt: "A landing page",
      rounds: [round([{ id: "q1", topic: "website", text: "acme.com" }])],
    });
    expect(intents(sites)).toEqual({ "https://acme.com": "own" });
    expect(sites[0]?.source).toEqual({ kind: "answer", round: 1, questionId: "q1", topic: "website" });
  });

  test("the reference question's answer is a reference", () => {
    const sites = collectSites({
      prompt: "A landing page",
      rounds: [round([{ id: "q1", topic: "reference", text: "https://linear.app" }])],
    });
    expect(intents(sites)).toEqual({ "https://linear.app": "reference" });
  });

  test("'our website is …' under another topic is an own-brand candidate (earlier rounds kept)", () => {
    const sites = collectSites({
      prompt: "A landing page",
      rounds: [
        round([{ id: "a", topic: "goal", text: "Sell coffee" }]),
        round([{ id: "b", topic: "audience", text: "Our website is https://acme.com" }]),
      ],
    });
    expect(intents(sites)).toEqual({ "https://acme.com": "own" });
    expect(sites[0]?.source.round).toBe(2);
  });

  test("a bare URL under a generic topic is ambiguous", () => {
    const sites = collectSites({
      prompt: "A landing page",
      rounds: [round([{ id: "a", topic: "goal", text: "https://acme.com" }])],
    });
    expect(intents(sites)).toEqual({ "https://acme.com": "unknown" });
  });

  test("an explicit statement beats the field: 'I like …' in the website question is a reference", () => {
    const sites = collectSites({
      prompt: "A landing page",
      rounds: [round([{ id: "a", topic: "website", text: "I like https://stripe.com" }])],
    });
    expect(intents(sites)).toEqual({ "https://stripe.com": "reference" });
  });

  test("own and reference in one text stay separated, by the words nearest each URL", () => {
    const sites = collectSites({
      prompt: "Our website is https://acme.com and I like https://stripe.com",
      rounds: [],
    });
    expect(intents(sites)).toEqual({ "https://acme.com": "own", "https://stripe.com": "reference" });
  });

  test("the same site said twice is one candidate", () => {
    const sites = collectSites({
      prompt: "Our site is https://acme.com/",
      rounds: [round([{ id: "q", topic: "website", text: "acme.com" }])],
    });
    expect(sites).toHaveLength(1);
    expect(sites[0]?.intent).toBe("own");
  });

  test("distinct pages of one host stay distinct candidates", () => {
    const sites = collectSites({
      prompt: "I like https://stripe.com/pricing and https://stripe.com/docs",
      rounds: [],
    });
    expect(sites.map((site) => site.url)).toEqual(["https://stripe.com/pricing", "https://stripe.com/docs"]);
  });

  test("the same site classified two ways with equal weight is ambiguous, not guessed", () => {
    const sites = collectSites({
      prompt: "Our website is https://acme.com",
      rounds: [round([{ id: "q", topic: "reference", text: "https://acme.com" }])],
    });
    expect(sites[0]?.intent).toBe("own");
    const clash = collectSites({
      prompt: "Our website is https://acme.com, and I like https://acme.com",
      rounds: [],
    });
    expect(clash[0]?.intent).toBe("unknown");
  });

  test("text with no URL, an unanswered question and a null answer add nothing", () => {
    const empty = round([{ id: "a", topic: "website", text: "no website yet" }]);
    empty.answers.b = null;
    expect(collectSites({ prompt: "A landing page", rounds: [empty] })).toEqual([]);
  });
});

describe("planSites: which site is looked up", () => {
  const own = (url: string): BriefSite => ({
    url,
    intent: "own",
    chosen: false,
    source: { kind: "prompt", round: null, questionId: null, topic: null },
  });

  test("one own candidate starts one lookup", () => {
    const planned = planSites(null, collectSites({ prompt: "Our site is https://acme.com", rounds: [] }), false);
    expect(planned.startUrl).toBe("https://acme.com");
    expect(planned.brand.status).toBe("looking");
    expect(planned.brand.lookupUrl).toBe("https://acme.com");
  });

  test("the same detection again does not start a second lookup", () => {
    const detected = collectSites({ prompt: "Our site is https://acme.com", rounds: [] });
    const first = planSites(null, detected, false);
    expect(planSites(first.brand, detected, false).startUrl).toBeNull();
  });

  test("a reference or an unresolved URL starts nothing", () => {
    const ref = planSites(null, collectSites({ prompt: "I like https://stripe.com", rounds: [] }), false);
    expect(ref.startUrl).toBeNull();
    expect(ref.brand.status).toBe("idle");
    const bare = planSites(null, collectSites({ prompt: "A page for https://acme.com", rounds: [] }), false);
    expect(bare.startUrl).toBeNull();
    expect(bare.brand.sites[0]?.intent).toBe("unknown");
  });

  test("two own candidates are both held back for a choice, never the first", () => {
    const planned = planSites(null, [own("https://a.com"), own("https://b.com")], false);
    expect(planned.startUrl).toBeNull();
    expect(intents(planned.brand.sites)).toEqual({ "https://a.com": "unknown", "https://b.com": "unknown" });
  });

  test("a later own-site URL does not replace the site already selected", () => {
    const first = planSites(null, [own("https://a.com")], false);
    const next = planSites(first.brand, [own("https://b.com")], false);
    expect(next.startUrl).toBeNull();
    expect(next.brand.lookupUrl).toBe("https://a.com");
    expect(intents(next.brand.sites)).toEqual({ "https://a.com": "own", "https://b.com": "unknown" });
  });

  test("a team with a saved brand keeps it: the site is recorded, nothing is looked up", () => {
    const planned = planSites(null, [own("https://a.com")], true);
    expect(planned.startUrl).toBeNull();
    expect(planned.brand.sites).toHaveLength(1);
    const saved: BriefBrandState = { ...emptyBrandState(), status: "saved" };
    expect(planSites(saved, [own("https://a.com")], false).startUrl).toBeNull();
  });

  test("a plan stored before sites existed reads as no sites and no lookup", () => {
    const legacy = { status: "found", facts: null, reason: null } as unknown as BriefBrandState;
    const planned = planSites(legacy, [], false);
    expect(planned.brand.sites).toEqual([]);
    expect(planned.startUrl).toBeNull();
  });
});

describe("selectSiteIntent: the inline My brand / Reference choice", () => {
  const ambiguous = planSites(null, collectSites({ prompt: "A page for https://acme.com", rounds: [] }), false).brand;

  test("My brand starts the lookup once", () => {
    const chosen = selectSiteIntent(ambiguous, "https://acme.com", "own", false);
    expect(chosen?.startUrl).toBe("https://acme.com");
    expect(chosen?.brand.sites[0]).toMatchObject({ intent: "own", chosen: true });
    const again = selectSiteIntent(chosen?.brand ?? null, "https://acme.com", "own", false);
    expect(again?.startUrl).toBeNull();
  });

  test("Reference keeps the site as reference context and looks nothing up", () => {
    const chosen = selectSiteIntent(ambiguous, "https://acme.com", "reference", false);
    expect(chosen?.startUrl).toBeNull();
    expect(chosen?.brand.status).toBe("idle");
    expect(chosen?.brand.sites[0]).toMatchObject({ intent: "reference", chosen: true });
  });

  test("changing My brand to Reference clears the lookup it started", () => {
    const own = selectSiteIntent(ambiguous, "https://acme.com", "own", false);
    const flipped = selectSiteIntent(own?.brand ?? null, "https://acme.com", "reference", false);
    expect(flipped?.brand).toMatchObject({ status: "idle", facts: null, lookupUrl: null });
  });

  test("picking one of several own candidates selects it and leaves the others unclassified", () => {
    const two = planSites(
      null,
      collectSites({ prompt: "Our site is https://a.com. Our website is https://b.com", rounds: [] }),
      false,
    ).brand;
    const picked = selectSiteIntent(two, "https://b.com", "own", false);
    expect(picked?.startUrl).toBe("https://b.com");
    expect(picked?.brand.sites.find((site) => site.url === "https://a.com")).toMatchObject({
      intent: "unknown",
    });
  });

  test("a saved team brand stays active and nothing is looked up", () => {
    const saved: BriefBrandState = { ...ambiguous, status: "saved" };
    const chosen = selectSiteIntent(saved, "https://acme.com", "own", true);
    expect(chosen?.startUrl).toBeNull();
    expect(chosen?.brand.status).toBe("saved");
  });

  test("a URL the plan never saw is not a choice", () => {
    expect(selectSiteIntent(ambiguous, "https://other.com", "own", false)).toBeNull();
  });
});

describe("what the planner and the brief do with the sites", () => {
  const websiteQuestion = question("w", "website");
  const input = (overrides: Partial<PlanRoundInput>): PlanRoundInput => ({
    prompt: "A landing page. I like https://stripe.com",
    deliverable: null,
    answers: [],
    brand: null,
    roundNumber: 1,
    ...overrides,
  });

  test("a liked site does not answer the website question; the client's own or unclassified site does", async () => {
    const asked = async (overrides: Partial<PlanRoundInput>) =>
      (await scriptedPlan(() => [websiteQuestion])(input(overrides))).questions;
    // The service says no own site was named: the URL in the words no longer counts.
    expect(await asked({ websiteAnswered: false })).toHaveLength(1);
    expect(await asked({ websiteAnswered: true })).toHaveLength(0);
    // The service's word is the only one: a URL in the words alone (maybe a reference) does not answer it.
    expect(await asked({})).toHaveLength(1);
  });

  test("the brief labels own, reference and unclassified sites apart and keeps the prompt and answers", () => {
    const site = (url: string, intent: BriefSite["intent"]): BriefSite => ({
      url,
      intent,
      chosen: false,
      source: { kind: "prompt", round: null, questionId: null, topic: null },
    });
    const composed = composeBrief({
      prompt: "Our website is https://acme.com",
      deliverable: "landing_page",
      summary: null,
      rounds: [round([{ id: "q", topic: "goal", text: "Sell beans" }])],
      brand: null,
      sites: [
        site("https://acme.com", "own"),
        site("https://stripe.com", "reference"),
        site("https://x.com", "unknown"),
      ],
      outcome: "build",
    });
    expect(composed.text.startsWith("Our website is https://acme.com")).toBe(true);
    expect(composed.text).toContain("- goal: Sell beans");
    expect(composed.text).toContain("Client's own website:\n- https://acme.com");
    expect(composed.text).toContain(
      "Reference sites (inspiration only, not the client's brand):\n- https://stripe.com",
    );
    expect(composed.text).toContain("do not treat as their brand or as a reference):\n- https://x.com");
  });

  test("a plan with no sites composes exactly as before", () => {
    const composed = composeBrief({
      prompt: "A landing page",
      deliverable: null,
      summary: null,
      rounds: [],
      brand: null,
      outcome: "build",
    });
    expect(composed.text).toBe("A landing page\n\n--- Brief ---");
  });
});

describe("sites typed in a note at Ready (#4462)", () => {
  const known = [
    {
      url: "https://roastery.example",
      intent: "own" as const,
      chosen: true,
      source: { kind: "answer" as const, round: 1, questionId: "q1", topic: "website" },
    },
  ];

  test("a new site in a note is context of unknown ownership, never the brand", () => {
    const sites = noteSites(known, "Our other shop is https://beans.example too");
    expect(sites.map((site) => [site.url, site.intent])).toEqual([["https://beans.example", "unknown"]]);
  });

  test("a site the note says they like stays a reference, and a site the plan holds is not repeated", () => {
    const sites = noteSites(known, "I like https://stripe.com and https://roastery.example");
    expect(sites.map((site) => [site.url, site.intent])).toEqual([["https://stripe.com", "reference"]]);
  });

  test("a note with no site adds nothing", () => {
    expect(noteSites(known, "Warm tone")).toEqual([]);
    expect(noteSites(known, undefined)).toEqual([]);
  });
});

describe("resyncAnswerSites: Adjust answers changes the sites the answers named", () => {
  const prompt = "A landing page";
  const answeredA = [round([{ id: "q-web", topic: "website", text: "https://a.example" }])];
  const answeredB = [round([{ id: "q-web", topic: "website", text: "https://b.example" }])];
  const foundA = (): BriefBrandState => {
    const looking = planSites(null, collectSites({ prompt, rounds: answeredA }), false).brand;
    return { ...looking, status: "found", facts: { name: "Site A", logoUrl: null, colors: [], tagline: null } };
  };

  test("a changed website answer drops the old site and its brand, and looks up the new one", () => {
    const next = resyncAnswerSites(foundA(), collectSites({ prompt, rounds: answeredB }), false);
    expect(intents(next.brand.sites)).toEqual({ "https://b.example": "own" });
    expect(next.brand).toMatchObject({ status: "looking", facts: null, lookupUrl: "https://b.example" });
    expect(next.startUrl).toBe("https://b.example");
  });

  test("an answer that no longer names a site clears the brand it found and looks nothing up", () => {
    const none = [round([{ id: "q-web", topic: "website", text: "I don't have a website yet" }])];
    const next = resyncAnswerSites(foundA(), collectSites({ prompt, rounds: none }), false);
    expect(next.brand).toMatchObject({ status: "idle", facts: null, lookupUrl: null, sites: [] });
    expect(next.startUrl).toBeNull();
  });

  test("answers that still name the same site keep its brand and start nothing", () => {
    const brand = foundA();
    const next = resyncAnswerSites(brand, collectSites({ prompt, rounds: answeredA }), false);
    expect(next.brand).toEqual(brand);
    expect(next.startUrl).toBeNull();
  });

  test("a site from the prompt is kept whatever the answers say", () => {
    const fromPrompt = "Our website is https://p.example";
    const current = planSites(null, collectSites({ prompt: fromPrompt, rounds: [] }), false).brand;
    const next = resyncAnswerSites(current, collectSites({ prompt: fromPrompt, rounds: answeredB }), false);
    expect(next.brand.sites.map((site) => site.url)).toContain("https://p.example");
    expect(next.brand.lookupUrl).toBe("https://p.example");
  });

  test("a saved team brand stays active: the old site goes, the new one is recorded, nothing is looked up", () => {
    const saved: BriefBrandState = {
      ...planSites(null, collectSites({ prompt, rounds: answeredA }), true).brand,
      status: "saved",
      facts: { name: "Saved Co", logoUrl: null, colors: [], tagline: null },
    };
    const next = resyncAnswerSites(saved, collectSites({ prompt, rounds: answeredB }), true);
    expect(intents(next.brand.sites)).toEqual({ "https://b.example": "own" });
    expect(next.brand).toMatchObject({ status: "saved", facts: { name: "Saved Co" } });
    expect(next.startUrl).toBeNull();
  });
});
