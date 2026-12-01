/**
 * Which websites the client named while briefing, and what each is for (#4462).
 *
 * Pure on purpose: no database, no crawl, no model. The service calls it with
 * what the plan holds and writes what it returns. The question it answers is
 * "whose site is this URL?", and a URL on its own never answers it:
 *
 *   - an explicit statement ("our website is …", "I like …") decides;
 *   - otherwise the field decides: the website question is the client's own
 *     site, the reference question is a site they like;
 *   - otherwise the site is `unknown`, and the client is asked inline. The
 *     planner never guesses, and no crawl starts for a site nobody claimed.
 *
 * A site's identity is its normalized URL, so the same site said twice, or
 * again on reload, is one candidate.
 */

import { extractUrlMatches } from "@/agent/brief-planner/brand-lookup.ts";
import type {
  BriefBrandState,
  BriefRound,
  BriefSite,
  BriefSiteIntent,
  BriefSiteSource,
} from "@/shared/types/brief-plan.ts";

/** The most sites one plan keeps: a pasted list cannot grow the plan without bound. */
export const MAX_BRIEF_SITES = 12;

/** The words before a URL that are read for its role: one clause, never a paragraph. */
const CLAUSE_WINDOW_CHARS = 90;

/** "our website is …": the client says the site is theirs. */
const OWN_MARKERS: readonly RegExp[] = [
  /\b(?:our|my)\s+(?:(?:company|brand|business|current|existing|main|new|old)\s+)?(?:web\s?site|site|homepage|home\s?page|landing\s?page|domain|store|shop)\b/gi,
  /\b(?:we\s+are|we're|find\s+us|visit\s+us|reach\s+us|live)\s+(?:at|on)\b/gi,
];

/** "I like …": the client says the site is an example, not theirs. */
const REFERENCE_MARKERS: readonly RegExp[] = [
  /\b(?:i|we|they)\s+(?:really\s+|also\s+)?(?:like|love|admire|prefer)\b/gi,
  /\b(?:just|something|anything|sites?|designs?|looks?|feels?|styled?|similar|a\s+bit|kind\s+of)\s+like\b/gi,
  /\bsimilar\s+to\b/gi,
  /\binspired\s+(?:by|from)\b/gi,
  /\binspiration\b/gi,
  /\breferences?\b/gi,
  /\bcompetitors?\b/gi,
  /\bin\s+the\s+style\s+of\b/gi,
  /\bsuch\s+as\b/gi,
  /\be\.g\./gi,
  /\bfor\s+example\b/gi,
  /\bmood\s?board\b/gi,
];

/** What the question a URL answers says about it, when the client did not. */
const TOPIC_INTENT: Readonly<Record<string, BriefSiteIntent>> = {
  website: "own",
  reference: "reference",
};

/** A site as detected: the plan's site, plus whether the client SAID what it is. */
export interface DetectedSite extends BriefSite {
  explicit?: boolean;
}

/**
 * The URL in its one stored form, or null when it is not a web address.
 *
 * Whitespace and the punctuation a sentence leaves on a URL are trimmed, the
 * host is lower-cased, the fragment and a trailing slash go, and a path or a
 * query the client typed stays: two pages of one host are two candidates. A
 * URL that carries credentials is refused, so a password never reaches the
 * plan or a log.
 */
export function normalizeSiteUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/[.,;:!?)\]}'"]+$/, "");
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname.includes(".")) return null;
  parsed.hash = "";
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
}

/** The position where the last of `markers` ends in `text`, or -1. */
function lastMarkerEnd(markers: readonly RegExp[], text: string): number {
  let last = -1;
  for (const marker of markers) {
    for (const found of text.matchAll(marker)) last = Math.max(last, (found.index ?? 0) + found[0].length);
  }
  return last;
}

/**
 * What the words right before a URL say it is: the marker nearest the URL
 * wins, so "our website is A and I like B" reads A as theirs and B as liked.
 */
function intentFromWords(before: string): "own" | "reference" | null {
  const sentenceBreak = Math.max(before.search(/[!?;\n](?=[^!?;\n]*$)/), -1);
  const lastDotBreak = [...before.matchAll(/\.\s/g)].at(-1);
  const start = Math.max(sentenceBreak + 1, lastDotBreak ? (lastDotBreak.index ?? 0) + 2 : 0);
  const clause = before.slice(Math.max(start, before.length - CLAUSE_WINDOW_CHARS));
  const own = lastMarkerEnd(OWN_MARKERS, clause);
  const reference = lastMarkerEnd(REFERENCE_MARKERS, clause);
  if (own < 0 && reference < 0) return null;
  return own > reference ? "own" : "reference";
}

/** The sites one piece of the client's text names. */
function detectInText(text: string, source: BriefSiteSource): DetectedSite[] {
  const detected: DetectedSite[] = [];
  let previousEnd = 0;
  for (const match of extractUrlMatches(text)) {
    const url = normalizeSiteUrl(match.url);
    const before = text.slice(previousEnd, match.start);
    previousEnd = match.end;
    if (!url) continue;
    const said = intentFromWords(before);
    const intent = said ?? (source.topic ? (TOPIC_INTENT[source.topic] ?? "unknown") : "unknown");
    detected.push({ url, intent, chosen: false, source, explicit: said !== null });
  }
  return detected;
}

/**
 * Every site the client named in the first prompt and in the answers they
 * submitted, in order of appearance, one entry per site.
 *
 * The same site named twice keeps the stronger reading: what the client said
 * beats what a field implies, and a field beats nothing. Two readings of equal
 * strength that disagree leave the site `unknown` — the client decides.
 */
export function collectSites(input: { prompt: string; rounds: BriefRound[] }): DetectedSite[] {
  const found = detectInText(input.prompt, { kind: "prompt", round: null, questionId: null, topic: null });
  input.rounds.forEach((round, index) => {
    for (const question of round.questions) {
      const text = round.answers[question.id]?.text;
      if (!text) continue;
      found.push(
        ...detectInText(text, { kind: "answer", round: index + 1, questionId: question.id, topic: question.topic }),
      );
    }
  });

  const rank = (site: DetectedSite): number => (site.explicit ? 2 : site.intent === "unknown" ? 0 : 1);
  const byUrl = new Map<string, DetectedSite>();
  for (const site of found) {
    const held = byUrl.get(site.url);
    if (!held) {
      byUrl.set(site.url, site);
    } else if (rank(site) > rank(held)) {
      byUrl.set(site.url, site);
    } else if (rank(site) === rank(held) && site.intent !== held.intent) {
      byUrl.set(site.url, { ...held, intent: "unknown", explicit: false });
    }
  }
  return [...byUrl.values()].slice(0, MAX_BRIEF_SITES);
}

/**
 * The sites a note typed at Ready names that the plan does not hold yet
 * (#4462). Nothing is looked up at build time, so a site there is never the
 * client's brand: one the client said they like is a reference, and every
 * other one reaches the build as context whose ownership is unknown.
 */
export function noteSites(known: BriefSite[], notes: string | undefined): BriefSite[] {
  if (!notes?.trim()) return [];
  const held = new Set(known.map((site) => site.url));
  return collectSites({ prompt: notes, rounds: [] })
    .filter((site) => !held.has(site.url))
    .slice(0, Math.max(0, MAX_BRIEF_SITES - known.length))
    .map(({ explicit: _explicit, ...site }) => ({
      ...site,
      intent: site.intent === "reference" ? "reference" : "unknown",
      chosen: false,
    }));
}

/** A brand state with nothing in it: what a plan with no brand and no site reads as. */
export function emptyBrandState(): BriefBrandState {
  return { status: "idle", facts: null, reason: null, sites: [], lookupUrl: null };
}

/** A stored state, with the fields a plan written before #4462 does not have. */
function withDefaults(state: BriefBrandState | null): BriefBrandState {
  const base = state ?? emptyBrandState();
  return { ...base, sites: base.sites ?? [], lookupUrl: base.lookupUrl ?? null };
}

/**
 * Folds the sites a round just detected into the sites the plan already has.
 *
 * What the client settled (`chosen`) and what an earlier call stored is never
 * rewritten, so the result is the same whether this runs once or on every
 * reload. Own-site candidates are then held to one: when the plan already
 * selected a site, or when two candidates compete, none is picked for the
 * client — each becomes `unknown` and is asked about inline.
 */
function reconcile(stored: BriefSite[], detected: DetectedSite[], lookupUrl: string | null): BriefSite[] {
  const sites: BriefSite[] = stored.map((site) => ({ ...site }));
  for (const found of detected) {
    const { explicit, ...site } = found;
    const held = sites.find((candidate) => candidate.url === site.url);
    if (!held) {
      if (sites.length < MAX_BRIEF_SITES) sites.push(site);
    } else if (!held.chosen && held.intent === "unknown" && explicit && site.intent !== "unknown") {
      held.intent = site.intent;
      held.source = site.source;
    }
  }
  const selected = (site: BriefSite): boolean => site.intent === "own" && (site.chosen || site.url === lookupUrl);
  const hasSelected = sites.some(selected);
  const competing = sites.filter((site) => site.intent === "own" && !selected(site));
  if (competing.length > 1 || (competing.length === 1 && hasSelected)) {
    for (const site of competing) site.intent = "unknown";
  }
  return sites;
}

/** The one own-brand site worth a lookup, or null when there is none or it is not settled. */
function lookupTarget(sites: BriefSite[]): string | null {
  const own = sites.filter((site) => site.intent === "own");
  return own.length === 1 ? (own[0]?.url ?? null) : null;
}

/** A lookup already started for this site leaves the brand where it is. */
function lookupAlreadyStarted(brand: BriefBrandState, url: string): boolean {
  return brand.lookupUrl === url && brand.status !== "idle";
}

/** What a change to the plan's sites decides: the brand to store, and the lookup to start, if any. */
export interface SitePlan {
  brand: BriefBrandState;
  startUrl: string | null;
}

/**
 * The plan's brand after a prompt or a round named some sites.
 *
 * `teamHasBrand` is the team's saved brand: it stays active, so the sites are
 * recorded and nothing is looked up. A lookup that was already started for
 * the selected site is never started twice.
 */
export function planSites(current: BriefBrandState | null, detected: DetectedSite[], teamHasBrand: boolean): SitePlan {
  const base = withDefaults(current);
  const sites = reconcile(base.sites, detected, base.lookupUrl);
  const brand: BriefBrandState = { ...base, sites };
  if (teamHasBrand || base.status === "saved") return { brand, startUrl: null };
  const target = lookupTarget(sites);
  if (!target || lookupAlreadyStarted(base, target)) return { brand, startUrl: null };
  return { brand: { ...brand, status: "looking", facts: null, reason: null, lookupUrl: target }, startUrl: target };
}

/**
 * The plan's brand after the client answered "My brand / Reference" for one
 * site, or null when the plan never saw that site.
 *
 * My brand selects the site and starts its lookup once; any other own
 * candidate stays unclassified context. Reference keeps the site
 * as inspiration and clears the lookup if it was the selected site. A saved
 * team brand stays active either way.
 */
export function selectSiteIntent(
  current: BriefBrandState | null,
  url: string,
  intent: "own" | "reference",
  teamHasBrand: boolean,
): SitePlan | null {
  const base = withDefaults(current);
  if (!base.sites.some((site) => site.url === url)) return null;
  const sites = base.sites.map((site): BriefSite => {
    if (site.url === url) return { ...site, intent, chosen: true };
    if (intent === "own" && site.intent === "own") return { ...site, intent: "unknown" };
    return site;
  });
  const brand: BriefBrandState = { ...base, sites };
  if (teamHasBrand || base.status === "saved") return { brand, startUrl: null };
  if (intent === "reference") {
    if (base.lookupUrl !== url) return { brand, startUrl: null };
    return { brand: { ...brand, status: "idle", facts: null, reason: null, lookupUrl: null }, startUrl: null };
  }
  if (lookupAlreadyStarted(base, url)) return { brand, startUrl: null };
  return { brand: { ...brand, status: "looking", facts: null, reason: null, lookupUrl: url }, startUrl: url };
}

/**
 * The plan's brand after "Adjust answers" replaced the answers (#4710).
 *
 * `detected` is every site the prompt and the NEW answers name. A site an
 * answer named is read again from those answers: one the client settled stays
 * while an answer still names it, every other one is detected afresh, and a
 * site no answer names any more is gone. A site from the prompt is untouched.
 *
 * When the site the lookup ran for is gone, so is what it found: the brand
 * goes back to idle (the lookup's late result no longer matches the plan and is
 * dropped), and the new answers' own site, if any, starts its own lookup. A
 * saved team brand stays active, as everywhere else: the sites are recorded
 * and nothing is looked up.
 */
export function resyncAnswerSites(
  current: BriefBrandState | null,
  detected: DetectedSite[],
  teamHasBrand: boolean,
): SitePlan {
  const base = withDefaults(current);
  const named = new Set(detected.map((site) => site.url));
  const kept = base.sites.filter((site) => site.source.kind !== "answer" || (site.chosen && named.has(site.url)));
  const lookupGone =
    base.lookupUrl !== null && !named.has(base.lookupUrl) && !kept.some((site) => site.url === base.lookupUrl);
  const resynced: BriefBrandState =
    lookupGone && base.status !== "saved"
      ? { ...base, sites: kept, status: "idle", facts: null, reason: null, lookupUrl: null }
      : { ...base, sites: kept };
  return planSites(resynced, detected, teamHasBrand);
}
