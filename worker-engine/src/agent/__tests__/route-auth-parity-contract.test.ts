/**
 * One question, one source: is a credential available for this route?
 *
 * The same defect was found twice in review, at two different doors — the
 * worker gate and then chat retries — because each was deriving "auth is
 * available" for itself, and each had quietly reduced it to "Studio holds a
 * service key". A personal Claude or Codex subscription is a first-class
 * product path, so that reduction refuses turns that genuinely run: exactly
 * the inverse of the silent substitution #1797 exists to stop.
 *
 * Two patches would have been whack-a-mole. This is the census instead. Every
 * production `RouteFacts` in the repository is built by one of the two
 * functions in `route-facts.ts`, `providerAuthAvailable` has no caller outside
 * that module, and every call site is enumerated below with the stance it takes
 * on personal credentials. A new door cannot ship with its own private notion
 * of auth availability without failing this file.
 *
 * ## Lane
 *
 * Named `*contract*.test.ts` under `src/agent/__tests__/`, the glob the
 * "Policy contract tests" step runs, because the Worker suites step excludes
 * `src/agent` and `src/api` wholesale.
 */

import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { acquiredRuntimeRouteFacts, creationRouteFacts, providerAuthAvailable } from "@/agent/route-facts.ts";
import type { PgPool } from "@/db/pool.ts";

const ROUTE_FACT_BUILDERS = ["creationRouteFacts", "acquiredRuntimeRouteFacts"] as const;

/** The module that owns the question. Its own uses are the definition, not a door. */
const OWNER = "src/agent/route-facts.ts";

type PersonalCredentialStance = "accounted" | "structurally-absent";

/**
 * Every production caller of a route-fact builder, and what it asserts about
 * the user's own provider account.
 *
 * `structurally-absent` is a claim about the PATH, not a convenience: a
 * schedule never carries personal credentials (`start-scheduled-turn.ts` says
 * so, and passes `personalSubscriptionActive: false` explicitly to its own
 * router), so the honest answer there is Studio's key alone.
 */
const DOORS: Record<string, { stance: PersonalCredentialStance; why: string }> = {
  "src/scheduling/scheduling-service.ts": {
    stance: "structurally-absent",
    why: "schedule creation — a schedule never receives personal credentials",
  },
  "src/scheduler/start-scheduled-turn.ts": {
    stance: "structurally-absent",
    why: "scheduled fire replay — same path, same absence",
  },
  "src/api/lib/agent-turn-admission.ts": {
    stance: "accounted",
    why:
      "the shared turn-entry boundary. #2491 moved chat admission out of agent-message.ts to here, " +
      "so chat, comment Send-to-AI and the legacy element-comment route now ask one place — which is " +
      "why this door being accounted matters more than when it served chat alone",
  },
  "src/queue/agent-worker.ts": {
    stance: "accounted",
    why: "the worker gate, reading the credential this turn actually resolved to",
  },
};

/** Anything that names a personal-credential fact when building route facts. */
const PERSONAL_CREDENTIAL_ARGUMENT = /personalCredentials(?:Active|Eligible)/;

/**
 * How far past a builder call to look for its arguments.
 *
 * Scoped to the call rather than the file on purpose: `agent-message.ts` also
 * names the fact in the enclosing probe's parameter list, so a whole-file
 * search would keep passing after the argument itself was dropped — verified
 * by deleting it and watching this file stay green until the window existed.
 * A window is a heuristic, but it is a heuristic that fails closed: the
 * argument has to appear at the call, and it is sized for the longest of the
 * declared calls — the worker gate's, whose reasoning comment sits between the
 * opening brace and the field.
 */
const CALL_ARGUMENT_WINDOW = 1_200;

function buildsFactsWithPersonalCredentials(text: string): boolean {
  return ROUTE_FACT_BUILDERS.some((builder) => {
    const call = new RegExp(`\\b${builder}\\s*\\(`, "g");
    for (const match of text.matchAll(call)) {
      const start = (match.index ?? 0) + match[0].length;
      if (PERSONAL_CREDENTIAL_ARGUMENT.test(text.slice(start, start + CALL_ARGUMENT_WINDOW))) return true;
    }
    return false;
  });
}

async function productionSources(): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for await (const path of new Glob("src/**/*.ts").scan(".")) {
    if (path.includes("__tests__") || path.endsWith(".test.ts")) continue;
    sources.set(path, await Bun.file(path).text());
  }
  return sources;
}

const SOURCES = await productionSources();

function callers(symbol: string): string[] {
  const call = new RegExp(`\\b${symbol}\\s*\\(`);
  return [...SOURCES.entries()]
    .filter(([path, text]) => path !== OWNER && call.test(text))
    .map(([path]) => path)
    .sort();
}

describe("every route-fact door is enumerated", () => {
  test("the callers of the route-fact builders are exactly the declared doors", () => {
    const found = [...new Set(ROUTE_FACT_BUILDERS.flatMap((builder) => callers(builder)))].sort();
    expect(found).toEqual(Object.keys(DOORS).sort());
  });

  test("the credential question has one owner: nothing else reads a provider key", () => {
    // `providerAuthAvailable` is the ONLY place a service credential is read
    // for routing. A second reader is a second answer, and two answers drift.
    expect(callers("providerAuthAvailable")).toEqual([]);
  });

  test("each door's declared stance matches what it actually passes", () => {
    for (const [path, { stance, why }] of Object.entries(DOORS)) {
      const text = SOURCES.get(path);
      if (!text) throw new Error(`declared door is gone: ${path}`);
      expect({ path, why, passesPersonalCredentials: buildsFactsWithPersonalCredentials(text) }).toEqual({
        path,
        why,
        passesPersonalCredentials: stance === "accounted",
      });
    }
  });
});

describe("a personal subscription is never worse off than a Studio key", () => {
  const NO_STUDIO_KEY: Record<string, string | undefined> = {};

  /** A pool that answers the one isolation probe `creationRouteFacts` makes. */
  const pool = {
    async query() {
      return { rows: [{ exists: false }] };
    },
  } as unknown as PgPool;

  test("the boundary: a personal account is authenticated with no Studio key present", async () => {
    const withPersonal = await creationRouteFacts(pool, {
      provider: "claude",
      projectId: null,
      personalCredentialsActive: true,
    });
    expect(withPersonal.authAvailable).toBe(true);
  });

  test("the worker gate: the same, for the credential the turn actually resolved to", () => {
    const facts = (personalCredentialsActive: boolean) =>
      acquiredRuntimeRouteFacts({
        provider: "codex",
        sandboxAcquired: true,
        filesystemPolicyCarried: true,
        deliveredMcpServers: [],
        personalCredentialsActive,
        env: NO_STUDIO_KEY,
      });
    expect(facts(true).authAvailable).toBe(true);
    // Still a real check: with neither credential there is nothing to run on.
    expect(facts(false).authAvailable).toBe(false);
  });

  test("a Studio key alone is still enough, so no path depends on a personal account", () => {
    expect(
      acquiredRuntimeRouteFacts({
        provider: "codex",
        sandboxAcquired: true,
        filesystemPolicyCarried: true,
        deliveredMcpServers: [],
        env: { CODEX_API_KEY: "present" },
      }).authAvailable,
    ).toBe(true);
  });

  test("presence only — the credential's value is never read", () => {
    expect(providerAuthAvailable("claude", { ANTHROPIC_API_KEY: "x" })).toBe(true);
    expect(providerAuthAvailable("claude", { ANTHROPIC_API_KEY: "" })).toBe(false);
  });
});
