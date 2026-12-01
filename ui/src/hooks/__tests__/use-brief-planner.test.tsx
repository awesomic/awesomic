// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BriefPlan } from "../../api/brief-planner";

function plan(status: BriefPlan["status"], rounds: BriefPlan["rounds"] = [], taskId = "task-1"): BriefPlan {
  return {
    taskId,
    status,
    prompt: "A landing page for a bakery",
    modelId: null,
    deliverable: "landing_page",
    templateTitle: null,
    summary: null,
    outcome: null,
    brand: null,
    plannerError: null,
    buildMessageId: null,
    maxRounds: 3,
    rounds,
    createdAt: "2026-11-03T09:00:00.000Z",
    updatedAt: "2026-11-03T09:00:00.000Z",
  };
}

const firstRound: BriefPlan["rounds"][number] = {
  questions: [
    {
      id: "q1",
      topic: "goal",
      header: "Main goal",
      text: "What should the page do?",
      kind: "choice",
      options: [{ id: "sell", label: "Sell something" }],
      allowOther: true,
    },
  ],
  answers: [{ questionId: "q1", optionIds: ["sell"] }],
  askedAt: "2026-11-03T09:00:00.000Z",
  answeredAt: "2026-11-03T09:01:00.000Z",
};

/** A request the test holds open, so a late answer can be released on purpose. */
type Deferred = { promise: Promise<BriefPlan>; release: (plan: BriefPlan) => void };
const deferreds = new Map<string, Deferred>();

function defer(taskId: string): Deferred {
  let release!: (plan: BriefPlan) => void;
  const promise = new Promise<BriefPlan>((resolve) => {
    release = resolve;
  });
  const held = { promise, release };
  deferreds.set(taskId, held);
  return held;
}

const fetchBriefPlan = mock((taskId: string): Promise<BriefPlan> => {
  const held = deferreds.get(taskId);
  if (held) return held.promise;
  return Promise.resolve(plan("planning", [firstRound], taskId));
});
const answerBrief = mock(
  async (_taskId: string, _input: unknown, _onProgress?: unknown, _signal?: AbortSignal): Promise<BriefPlan> =>
    plan("ready", [firstRound]),
);
const buildBrief = mock(async (_taskId: string, _input: unknown) => ({
  status: "built" as const,
  messageId: "message-1",
  sessionId: "session-1",
  text: "A landing page for a bakery\n\n--- Brief ---",
  outcome: "build" as const,
  replay: false,
}));
const confirmBriefBrand = mock(async (_taskId: string) => ({ status: "saved" as const, saved: true, existing: false }));
const retryBrief = mock(async (_taskId: string): Promise<BriefPlan> => plan("planning", [firstRound]));
const adjustBrief = mock(async (_taskId: string, _input: unknown): Promise<BriefPlan> => plan("ready", [firstRound]));
const fetchPlannerDecision = mock(async (_taskId: string) => null);
const chooseBriefSiteIntent = mock(
  async (_taskId: string, _input: unknown): Promise<BriefPlan | null> => plan("planning", [firstRound]),
);
// Keep the module's real constants (the Pick for me palette grammar) and replace only its calls.
const realBriefPlanner = await import("../../api/brief-planner");
mock.module("../../api/brief-planner", () => ({
  ...realBriefPlanner,
  fetchBriefPlan,
  retryBrief,
  adjustBrief,
  fetchPlannerDecision,
  answerBrief,
  buildBrief,
  confirmBriefBrand,
  chooseBriefSiteIntent,
}));
const { ApiError } = await import("../../api/client");

const { useBriefPlanner } = await import("../use-brief-planner");
const { briefHoldsComposer } = await import("../../lib/brief-planner/plan");
type Controller = ReturnType<typeof useBriefPlanner>;

let root: Root | null = null;
let container: HTMLElement | null = null;
const latest: { controller: Controller | null } = { controller: null };

const built: Array<{ sessionId: string; messageId: string; text: string }> = [];

function Probe({ taskId }: { taskId: string | null }) {
  latest.controller = useBriefPlanner(taskId, (result) => {
    built.push({ sessionId: result.sessionId, messageId: result.messageId, text: result.content });
  });
  return null;
}

async function mount(taskId: string | null = "task-1"): Promise<void> {
  await act(async () => root?.render(<Probe taskId={taskId} />));
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  built.length = 0;
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  latest.controller = null;
  fetchBriefPlan.mockClear();
  answerBrief.mockClear();
  buildBrief.mockClear();
  confirmBriefBrand.mockClear();
  chooseBriefSiteIntent.mockClear();
  deferreds.clear();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

test("a double click on Build my version sends one build", async () => {
  await mount();
  expect(latest.controller?.plan?.rounds.length).toBe(1);

  await act(async () => {
    const first = latest.controller?.build("build");
    const second = latest.controller?.build("build");
    await Promise.all([first, second]);
  });

  expect(buildBrief).toHaveBeenCalledTimes(1);
});

test("after a failed build, the retry sends the same build again instead of reloading the plan", async () => {
  await mount();
  buildBrief.mockImplementationOnce(async () => {
    throw new Error("The build could not be started.");
  });
  await act(async () => {
    await latest.controller?.build("skip");
  });
  expect(latest.controller?.buildFailed).toBe(true);
  const loadsBefore = fetchBriefPlan.mock.calls.length;

  await act(async () => {
    await latest.controller?.retry();
  });

  expect(buildBrief).toHaveBeenCalledTimes(2);
  expect(buildBrief.mock.calls[1]?.[1]).toEqual({ outcome: "skip" });
  expect(latest.controller?.buildFailed).toBe(false);
  // The one load after the retry is the successful build's read-back.
  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore + 1);
});

test("the skip builds once", async () => {
  await mount();
  await act(async () => {
    await latest.controller?.build("skip");
  });
  expect(buildBrief).toHaveBeenCalledTimes(1);
  expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "skip" });
});

test("a reload mid-planning resumes at the same round, with the answers kept", async () => {
  await mount();
  expect(latest.controller?.plan?.status).toBe("planning");
  expect(latest.controller?.plan?.rounds[0]?.answers).toEqual(firstRound.answers);

  // The person reloads the task: the page is mounted again from scratch and the
  // plan comes back from the server.
  act(() => root?.unmount());
  root = createRoot(container as unknown as HTMLElement);
  await mount();

  expect(fetchBriefPlan).toHaveBeenCalledTimes(2);
  expect(latest.controller?.plan?.rounds.length).toBe(1);
  expect(latest.controller?.plan?.rounds[0]?.answers).toEqual(firstRound.answers);
  expect(latest.controller?.plan?.status).toBe("planning");
});

test("answering a round sends the answers of the round on screen", async () => {
  await mount();
  await act(async () => {
    await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });
  expect(answerBrief).toHaveBeenCalledTimes(1);
  // The answers travel as a list, each carrying its question id.
  expect(answerBrief.mock.calls[0]?.[1]).toEqual({
    round: 1,
    answers: [{ questionId: "q1", optionIds: ["sell"] }],
  });
  expect(latest.controller?.plan?.status).toBe("ready");
});

test("a build the server accepted is handed over, so the chat adopts the session", async () => {
  await mount();
  built.length = 0;
  await act(async () => {
    await latest.controller?.build("build");
  });

  // Without this the chat never subscribes to the session the build opened,
  // and the agent's answer never arrives.
  expect(built).toHaveLength(1);
  expect(built[0]?.sessionId).toBe("session-1");
  expect(built[0]?.messageId).toBe("message-1");
  expect(built[0]?.text).toContain("--- Brief ---");
});

test("a plan that arrives for the task we left never lands on the task we are on", async () => {
  // The first task's plan is still on the wire when the person moves on.
  const late = defer("task-1");
  await mount("task-1");

  // The person moves to another task: its own plan arrives.
  await mount("task-2");
  expect(latest.controller?.plan?.taskId).toBe("task-2");

  // Now the old task answers, late.
  await act(async () => {
    late.release(plan("planning", [firstRound], "task-1"));
    await late.promise;
  });

  // The panel still shows the task the person is on.
  expect(latest.controller?.plan?.taskId).toBe("task-2");
});

test("a failed build is read back, so a plan the server restored leaves the building state", async () => {
  // The plan was left in `building` by an interrupted build.
  fetchBriefPlan.mockImplementationOnce(async () => plan("building", [firstRound]));
  await mount();
  expect(latest.controller?.plan?.status).toBe("building");

  buildBrief.mockImplementationOnce(async () => {
    throw new Error("The build could not be started.");
  });
  // The server put the plan back to `ready` after the failed build.
  fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
  await act(async () => {
    await latest.controller?.build("build", { notes: "Warm colours" });
  });

  expect(latest.controller?.plan?.status).toBe("ready");
  expect(latest.controller?.buildFailed).toBe(true);
  expect(latest.controller?.error).toBe("The build could not be started.");

  await act(async () => {
    await latest.controller?.retry();
  });
  expect(buildBrief.mock.calls[1]?.[1]).toEqual({ outcome: "build", extras: { notes: "Warm colours" } });
});

test("after an answer lost to a network failure, the retry sends the same answers again instead of reloading the plan", async () => {
  await mount();
  answerBrief.mockImplementationOnce(async () => {
    // A network failure reaches the hook as a plain error, not an ApiError.
    throw new Error("The answer could not be saved.");
  });
  await act(async () => {
    await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });
  expect(latest.controller?.error).toBe("The answer could not be saved.");
  expect(latest.controller?.buildFailed).toBe(false);
  const loadsBefore = fetchBriefPlan.mock.calls.length;

  await act(async () => {
    await latest.controller?.retry();
  });

  expect(answerBrief).toHaveBeenCalledTimes(2);
  expect(answerBrief.mock.calls[1]?.[1]).toEqual(answerBrief.mock.calls[0]?.[1]);
  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore);
  expect(latest.controller?.error).toBeNull();
  expect(latest.controller?.plan?.status).toBe("ready");
});

test("after a failed load, the retry loads the plan again", async () => {
  fetchBriefPlan.mockImplementationOnce(async () => {
    throw new Error("The brief could not be loaded.");
  });
  await mount();
  expect(latest.controller?.error).toBe("The brief could not be loaded.");

  await act(async () => {
    await latest.controller?.retry();
  });

  expect(fetchBriefPlan).toHaveBeenCalledTimes(2);
  expect(answerBrief).not.toHaveBeenCalled();
  expect(buildBrief).not.toHaveBeenCalled();
  expect(latest.controller?.error).toBeNull();
  expect(latest.controller?.plan?.status).toBe("planning");
});

test("a build that fails after the person moved to another task leaves the new task loaded, its composer open", async () => {
  await mount("task-1");
  let failBuild!: (err: Error) => void;
  buildBrief.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failBuild = reject;
      }),
  );
  let building: Promise<void> | undefined;
  await act(async () => {
    building = latest.controller?.build("build");
  });

  // The person moves to a task whose brief is already built.
  fetchBriefPlan.mockImplementationOnce(async () => plan("built", [firstRound], "task-2"));
  await mount("task-2");
  expect(latest.controller?.plan?.taskId).toBe("task-2");
  expect(latest.controller?.loading).toBe(false);

  // The first task's build fails now; its read-back must not touch task-2.
  const loadsBefore = fetchBriefPlan.mock.calls.length;
  await act(async () => {
    failBuild(new Error("The build could not be started."));
    await building;
  });

  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore);
  expect(latest.controller?.plan?.taskId).toBe("task-2");
  expect(latest.controller?.loading).toBe(false);
  expect(latest.controller?.error).toBeNull();
  expect(
    briefHoldsComposer({ plan: latest.controller?.plan ?? null, loading: latest.controller?.loading ?? true }),
  ).toBe(false);
});

const refusedAnswers: Array<[string, () => InstanceType<typeof ApiError>]> = [
  ["a 409 conflict", () => new ApiError({ status: 409, body: { error: "This round is no longer the current one" } })],
  ["a 400 the round can never accept", () => new ApiError({ status: 400, body: { error: "Unknown question" } })],
  [
    "a reply the schema rejected (the planner was turned off)",
    () => new ApiError({ kind: "schema_mismatch", status: 200, issues: [], received: { status: "skipped_disabled" } }),
  ],
];

for (const [name, refusal] of refusedAnswers) {
  test(`after an answer refused with ${name}, the retry reloads the plan instead of sending the same answers`, async () => {
    await mount();
    answerBrief.mockImplementationOnce(async () => {
      throw refusal();
    });
    await act(async () => {
      await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
    });
    expect(latest.controller?.error).not.toBeNull();
    // The refusal reads the plan again at once, so the card never stays on a round that can no longer land.
    expect(fetchBriefPlan.mock.calls.length).toBe(2);
    const loadsBefore = fetchBriefPlan.mock.calls.length;

    fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
    await act(async () => {
      await latest.controller?.retry();
    });

    expect(answerBrief).toHaveBeenCalledTimes(1);
    expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore + 1);
    expect(latest.controller?.error).toBeNull();
    expect(latest.controller?.plan?.status).toBe("ready");
  });
}

test("after an answer that failed with a 5xx, the retry sends the same answers again", async () => {
  await mount();
  answerBrief.mockImplementationOnce(async () => {
    throw new ApiError({ status: 503, body: { error: "Service unavailable" } });
  });
  await act(async () => {
    await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });
  const loadsBefore = fetchBriefPlan.mock.calls.length;

  await act(async () => {
    await latest.controller?.retry();
  });

  expect(answerBrief).toHaveBeenCalledTimes(2);
  expect(answerBrief.mock.calls[1]?.[1]).toEqual(answerBrief.mock.calls[0]?.[1]);
  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore);
  expect(latest.controller?.plan?.status).toBe("ready");
});

test("Use this brand keeps the found brand and reads the plan again", async () => {
  await mount();
  const loadsBefore = fetchBriefPlan.mock.calls.length;
  await act(async () => {
    await latest.controller?.confirmBrand();
  });
  expect(confirmBriefBrand).toHaveBeenCalledTimes(1);
  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore + 1);
  expect(latest.controller?.error).toBeNull();
});

test("a team that already has a brand is told it was kept, not that saving failed", async () => {
  confirmBriefBrand.mockImplementationOnce(async () => {
    throw new ApiError({ status: 409, body: { status: "existing", saved: false, existing: true } });
  });
  await mount();
  await act(async () => {
    await latest.controller?.confirmBrand();
  });
  expect(latest.controller?.error).toBe("Your team already has a brand, so we kept it.");
});

test("a confirmation refused because the planner is off says the brand was not saved", async () => {
  confirmBriefBrand.mockImplementationOnce(async () => {
    throw new ApiError({ status: 409, body: { status: "disabled", saved: false, existing: false } });
  });
  await mount();
  const loadsBefore = fetchBriefPlan.mock.calls.length;
  await act(async () => {
    await latest.controller?.confirmBrand();
  });
  // A 409 is an answer: the plan is read again, and the person is told why.
  expect(fetchBriefPlan.mock.calls.length).toBe(loadsBefore + 1);
  expect(latest.controller?.error).toBe("The planner is off, so the brand was not saved.");
});

/** The brand poll's interval, captured so a test ticks it by hand. */
function captureInterval(): { tick: () => Promise<void>; cleared: () => boolean; restore: () => void } {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  let callback: (() => void) | null = null;
  let isCleared = false;
  const id = 4242;
  globalThis.setInterval = ((fn: () => void) => {
    callback = fn;
    isCleared = false;
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((handle: unknown) => {
    if (handle === id) isCleared = true;
  }) as unknown as typeof clearInterval;
  return {
    tick: async () => {
      if (isCleared || !callback) return;
      await act(async () => {
        callback?.();
        await Promise.resolve();
      });
    },
    cleared: () => isCleared,
    restore: () => {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

const looking: BriefPlan["brand"] = { status: "looking", reason: null, facts: null };
const found: BriefPlan["brand"] = {
  status: "found",
  reason: null,
  facts: {
    name: "Roastery",
    logoUrl: null,
    colors: ["#b45309"],
    tagline: null,
  },
};

test("a poll response older than the answer that landed never rolls the round back; only its brand is taken", async () => {
  const timer = captureInterval();
  try {
    const openRound: BriefPlan["rounds"][number] = { ...firstRound, answers: [], answeredAt: null };
    fetchBriefPlan.mockImplementationOnce(async () => ({ ...plan("planning", [openRound]), brand: looking }));
    await mount();
    expect(latest.controller?.plan?.brand?.status).toBe("looking");

    // The poll asks; the server answers with the plan as it was before the answer.
    const stale = defer("task-1");
    await timer.tick();

    const secondRound: BriefPlan["rounds"][number] = {
      ...firstRound,
      questions: firstRound.questions.map((question) => ({ ...question, id: "q2" })),
      answers: [],
      answeredAt: null,
    };
    answerBrief.mockImplementationOnce(async () => ({
      ...plan("planning", [firstRound, secondRound]),
      brand: looking,
    }));
    await act(async () => {
      await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
    });
    expect(latest.controller?.plan?.rounds).toHaveLength(2);

    // The stale poll lands now, carrying one round and the brand it found.
    await act(async () => {
      stale.release({ ...plan("planning", [openRound]), brand: found });
      await stale.promise;
    });

    // The round the person is on, and its answers, stay; the brand moves on.
    expect(latest.controller?.plan?.rounds).toHaveLength(2);
    expect(latest.controller?.plan?.rounds[0]?.answers).toEqual(firstRound.answers);
    expect(latest.controller?.plan?.brand?.status).toBe("found");
  } finally {
    timer.restore();
  }
});

test("a brand stuck looking stops the poll after a bounded number of reads", async () => {
  const timer = captureInterval();
  try {
    // The server keeps answering `looking`, as after a worker died mid-crawl.
    fetchBriefPlan.mockImplementation(async (taskId: string) => ({
      ...plan("planning", [firstRound], taskId),
      brand: looking,
    }));
    await mount();
    const loadsAfterMount = fetchBriefPlan.mock.calls.length;

    for (let index = 0; index < 100; index += 1) await timer.tick();

    expect(timer.cleared()).toBe(true);
    const polls = fetchBriefPlan.mock.calls.length - loadsAfterMount;
    expect(polls).toBeGreaterThan(0);
    expect(polls).toBeLessThan(100);
  } finally {
    timer.restore();
    fetchBriefPlan.mockImplementation((taskId: string): Promise<BriefPlan> => {
      const held = deferreds.get(taskId);
      if (held) return held.promise;
      return Promise.resolve(plan("planning", [firstRound], taskId));
    });
  }
});

test("after Skip questions a composer send is a note for the skip build, never an agent turn", async () => {
  // The plan is still planning: Skip questions is the person's choice on screen, the server builds on "skip".
  await mount();
  await act(async () => {
    await latest.controller?.answerFromComposer("Use our blue");
  });
  expect(answerBrief).not.toHaveBeenCalled();
  expect(buildBrief).not.toHaveBeenCalled();
  expect(latest.controller?.notes).toEqual(["Use our blue"]);

  await act(async () => {
    await latest.controller?.build("skip");
  });
  expect(buildBrief).toHaveBeenCalledTimes(1);
  expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "skip", extras: { notes: "Use our blue" } });
});

test("a planner switched off mid-plan is a state, not an error: nothing more is asked", async () => {
  await mount();
  answerBrief.mockImplementationOnce(async () => ({ switchedOff: true }) as unknown as BriefPlan);
  let saved: boolean | undefined;
  await act(async () => {
    saved = await latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });
  expect(saved).toBe(false);
  expect(latest.controller?.plannerOff).toBe(true);
  expect(latest.controller?.error).toBeNull();
  expect(latest.controller?.plan?.status).toBe("planning");
});

test("moving to another task stops the planning request still running for the one we left", async () => {
  let seen: AbortSignal | undefined;
  answerBrief.mockImplementationOnce(
    (_taskId: string, _input: unknown, _onProgress?: unknown, signal?: AbortSignal) =>
      new Promise<BriefPlan>((_resolve, reject) => {
        seen = signal;
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  );
  await mount();
  await act(async () => {
    void latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
    await Promise.resolve();
  });
  expect(seen?.aborted).toBe(false);
  await mount("task-2");
  expect(seen?.aborted).toBe(true);
  expect(latest.controller?.plan?.taskId).toBe("task-2");
  expect(latest.controller?.error).toBeNull();
});

test("notes typed once the brief is ready go with the build, and nothing is sent before it", async () => {
  fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
  await mount();
  await act(async () => {
    await latest.controller?.answerFromComposer("Warm tone, no stock photos");
  });
  expect(answerBrief).not.toHaveBeenCalled();
  expect(buildBrief).not.toHaveBeenCalled();
  expect(latest.controller?.notes).toEqual(["Warm tone, no stock photos"]);

  await act(async () => {
    await latest.controller?.build("build");
  });
  expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "build", extras: { notes: "Warm tone, no stock photos" } });
});

test("My brand sends the site's role and shows the plan the server answers", async () => {
  await mount();
  await act(async () => {
    await latest.controller?.chooseSite("https://roastery.example/", "own");
  });
  expect(chooseBriefSiteIntent).toHaveBeenCalledTimes(1);
  expect(chooseBriefSiteIntent.mock.calls[0]?.[1]).toEqual({ url: "https://roastery.example/", intent: "own" });
  expect(latest.controller?.error).toBeNull();
});

test("a poll answered for an earlier site never undoes a newer site choice", async () => {
  const timer = captureInterval();
  try {
    const siteA = { ...looking, sites: [], lookupUrl: "https://a.example" } as BriefPlan["brand"];
    const siteB = { ...looking, sites: [], lookupUrl: "https://b.example" } as BriefPlan["brand"];
    fetchBriefPlan.mockImplementationOnce(async () => ({ ...plan("planning", [firstRound]), brand: siteA }));
    await mount();
    const stale = defer("task-1");
    await timer.tick();

    chooseBriefSiteIntent.mockImplementationOnce(async () => ({ ...plan("planning", [firstRound]), brand: siteB }));
    await act(async () => {
      await latest.controller?.chooseSite("https://b.example", "own");
    });
    await act(async () => {
      stale.release({
        ...plan("planning", [firstRound]),
        brand: { ...found, lookupUrl: "https://a.example" } as BriefPlan["brand"],
      });
      await stale.promise;
    });

    expect(latest.controller?.plan?.brand?.status).toBe("looking");
    expect(latest.controller?.plan?.brand?.lookupUrl).toBe("https://b.example");
  } finally {
    timer.restore();
  }
});

test("a poll for the same lookup never undoes a choice made for another site meanwhile", async () => {
  const timer = captureInterval();
  try {
    const source = { kind: "prompt", round: null, questionId: null, topic: null } as const;
    const siteA = { url: "https://a.example/", intent: "own", chosen: true, source } as const;
    const siteBUnknown = { url: "https://b.example/", intent: "unknown", chosen: false, source } as const;
    const siteBReference = { ...siteBUnknown, intent: "reference", chosen: true } as const;
    const lookingA = { ...looking, lookupUrl: "https://a.example/" };
    fetchBriefPlan.mockImplementationOnce(async () => ({
      ...plan("planning", [firstRound]),
      brand: { ...lookingA, sites: [siteA, siteBUnknown] },
    }));
    await mount();
    // The poll leaves while site B is still unclassified.
    const stale = defer("task-1");
    await timer.tick();

    // B is classified as a reference; A's lookup is still the one running.
    chooseBriefSiteIntent.mockImplementationOnce(async () => ({
      ...plan("planning", [firstRound]),
      brand: { ...lookingA, sites: [siteA, siteBReference] },
    }));
    await act(async () => {
      await latest.controller?.chooseSite("https://b.example/", "reference");
    });
    // The older poll lands with A's brand found and B still unclassified.
    await act(async () => {
      stale.release({
        ...plan("planning", [firstRound]),
        brand: { ...found, lookupUrl: "https://a.example/", sites: [siteA, siteBUnknown] },
      });
      await stale.promise;
    });

    // The lookup's result is taken; the choice for B stays.
    expect(latest.controller?.plan?.brand?.status).toBe("found");
    expect(latest.controller?.plan?.brand?.sites).toEqual([siteA, siteBReference]);
  } finally {
    timer.restore();
  }
});

describe("notes typed once the brief is ready", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    Object.assign(window, {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
  });

  test("survive a reload, and are gone once the build carried them", async () => {
    fetchBriefPlan.mockImplementation(async () => plan("ready", [firstRound]));
    try {
      await mount();
      await act(async () => {
        await latest.controller?.answerFromComposer("Warm tone");
      });
      act(() => root?.unmount());
      root = createRoot(container as unknown as HTMLElement);
      await mount();
      expect(latest.controller?.notes).toEqual(["Warm tone"]);

      await act(async () => {
        await latest.controller?.build("skip");
      });
      expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "skip", extras: { notes: "Warm tone" } });
      expect(stored.size).toBe(0);
    } finally {
      fetchBriefPlan.mockImplementation((taskId: string) => {
        const held = deferreds.get(taskId);
        if (held) return held.promise;
        return Promise.resolve(plan("planning", [firstRound], taskId));
      });
    }
  });

  test("two notes sent in the same moment both land, and the build carries both", async () => {
    fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
    await mount();
    await act(async () => {
      await Promise.all([
        latest.controller?.answerFromComposer("first"),
        latest.controller?.answerFromComposer("second"),
      ]);
    });
    expect(latest.controller?.notes).toEqual(["first", "second"]);
    await act(async () => {
      await latest.controller?.build("build");
    });
    expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "build", extras: { notes: "first\nsecond" } });
  });

  test("a note sent while the build is starting is refused, so the composer keeps it", async () => {
    fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
    await mount();
    let release!: () => void;
    buildBrief.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ status: "built", messageId: "m", sessionId: "s", text: "t", outcome: "build", replay: false });
        }),
    );
    let refused: string | null = null;
    await act(async () => {
      const building = latest.controller?.build("build");
      await latest.controller?.answerFromComposer("Too late").catch((error: Error) => {
        refused = error.message;
      });
      release();
      await building;
    });
    expect(refused).not.toBeNull();
    expect(buildBrief.mock.calls[0]?.[1]).toEqual({ outcome: "build" });
  });

  test("notes past the server's limit are refused before they could block Build and Skip", async () => {
    fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
    await mount();
    await act(async () => {
      await latest.controller?.answerFromComposer("a".repeat(1_500));
    });
    let refused: string | null = null;
    await act(async () => {
      await latest.controller?.answerFromComposer("b".repeat(600)).catch((error: Error) => {
        refused = error.message;
      });
    });
    expect(refused).not.toBeNull();
    expect(latest.controller?.notes).toHaveLength(1);
  });
});

test("an answer still out on the task we left never holds the buttons of the task we are on", async () => {
  await mount("task-1");
  let releaseA!: (value: BriefPlan) => void;
  answerBrief.mockImplementationOnce(
    () =>
      new Promise<BriefPlan>((resolve) => {
        releaseA = resolve;
      }),
  );
  let pendingA: Promise<boolean> | undefined;
  await act(async () => {
    pendingA = latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });

  // The person moves to another task while task 1's answer is still out.
  await mount("task-2");
  expect(latest.controller?.busy).toBe(false);
  await act(async () => {
    await latest.controller?.build("skip");
  });
  expect(buildBrief).toHaveBeenCalledTimes(1);
  expect(buildBrief.mock.calls[0]?.[0]).toBe("task-2");

  await act(async () => {
    releaseA(plan("ready", [firstRound]));
    await pendingA;
  });
});

test("an old request on a task we left and came back to never releases a newer build's guard", async () => {
  await mount("task-1");
  let releaseOld!: (value: BriefPlan) => void;
  answerBrief.mockImplementationOnce(
    () =>
      new Promise<BriefPlan>((resolve) => {
        releaseOld = resolve;
      }),
  );
  let oldAnswer: Promise<boolean> | undefined;
  await act(async () => {
    oldAnswer = latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
  });
  await mount("task-2");
  await mount("task-1");

  let releaseBuild!: () => void;
  buildBrief.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseBuild = () =>
          resolve({ status: "built", messageId: "m", sessionId: "s", text: "t", outcome: "build", replay: false });
      }),
  );
  let building: Promise<void> | undefined;
  await act(async () => {
    building = latest.controller?.build("build");
  });
  // The old answer lands while the new build is still out.
  await act(async () => {
    releaseOld(plan("ready", [firstRound]));
    await oldAnswer;
  });
  expect(latest.controller?.busy).toBe(true);
  // A second press is still refused: one build.
  await act(async () => {
    await latest.controller?.build("build");
  });
  expect(buildBrief).toHaveBeenCalledTimes(1);
  await act(async () => {
    releaseBuild();
    await building;
  });
});

test("a build that lands after the person moved to another task never hands its session to this chat", async () => {
  await mount("task-1");
  let releaseBuild!: () => void;
  buildBrief.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseBuild = () =>
          resolve({ status: "built", messageId: "m-1", sessionId: "s-1", text: "t", outcome: "build", replay: false });
      }),
  );
  let building: Promise<void> | undefined;
  await act(async () => {
    building = latest.controller?.build("build");
  });
  await mount("task-2");
  await act(async () => {
    releaseBuild();
    await building;
  });
  expect(built).toEqual([]);
  expect(latest.controller?.plan?.taskId).toBe("task-2");
});

describe("the planner harness (#4710)", () => {
  test("while a round is planned, the hook shows the planner's thinking, then clears it", async () => {
    await mount();
    let release!: (value: BriefPlan) => void;
    answerBrief.mockImplementationOnce((_taskId: string, _input: unknown, onProgress?: unknown) => {
      const listener = onProgress as (event: { type: "thinking"; text: string } | { type: "writing" }) => void;
      listener({ type: "thinking", text: "The request names " });
      listener({ type: "thinking", text: "a bakery." });
      listener({ type: "writing" });
      return new Promise<BriefPlan>((resolve) => {
        release = resolve;
      });
    });
    let pending: Promise<boolean> | undefined;
    await act(async () => {
      pending = latest.controller?.answer([{ questionId: "q1", optionIds: ["sell"] }]);
      await Promise.resolve();
    });
    expect(latest.controller?.progress).toEqual({ thinking: "The request names a bakery.", writing: true });
    await act(async () => {
      release(plan("ready", [firstRound]));
      await pending;
    });
    expect(latest.controller?.progress).toBeNull();
  });

  test("Try again runs the failed planning once, even on a double click", async () => {
    fetchBriefPlan.mockImplementationOnce(async () => ({
      ...plan("ready"),
      plannerError: "Planning stopped: the model could not be reached. Try again, or build from your request.",
      plannerFailure: "provider_error" as const,
    }));
    await mount();
    retryBrief.mockClear();
    await act(async () => {
      await Promise.all([latest.controller?.retryPlanning(), latest.controller?.retryPlanning()]);
    });
    expect(retryBrief).toHaveBeenCalledTimes(1);
    expect(latest.controller?.plan?.status).toBe("planning");
  });

  test("Adjust answers sends each round's answers and keeps the brief Ready", async () => {
    fetchBriefPlan.mockImplementationOnce(async () => plan("ready", [firstRound]));
    await mount();
    adjustBrief.mockClear();
    let saved: boolean | undefined;
    await act(async () => {
      saved = await latest.controller?.adjust([{ round: 1, answers: [{ questionId: "q1", text: "Book calls" }] }]);
    });
    expect(saved).toBe(true);
    expect(adjustBrief.mock.calls[0]?.[1]).toEqual({
      rounds: [{ round: 1, answers: [{ questionId: "q1", text: "Book calls" }] }],
    });
    expect(buildBrief).not.toHaveBeenCalled();
  });

  test("a task the planner sent straight to build shows its decision", async () => {
    const decision = {
      outcome: "complete" as const,
      taskType: "deck",
      taskTypeLabel: "Pitch deck or presentation",
      latencyMs: 2_100,
      questionsAsked: 0,
      planSteps: ["Lay out the slides"],
    };
    fetchBriefPlan.mockImplementationOnce(async () => {
      throw new ApiError({ status: 404, body: null });
    });
    fetchPlannerDecision.mockImplementationOnce(async () => decision as never);
    await mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.controller?.plan).toBeNull();
    expect(latest.controller?.straightDecision).toEqual(decision);
  });
});
