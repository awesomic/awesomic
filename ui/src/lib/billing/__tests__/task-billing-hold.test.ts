import { describe, expect, test } from "bun:test";
import type { BillingStatus } from "../../../api/billing";
import { heldTaskReturnPath, outOfBudget, talentResumeHoldBanner, taskBillingHoldBanner } from "../task-billing-hold";

const TASK = "3f2c1a9e-5b7d-4c8e-9f10-2a3b4c5d6e7f";
const base = {
  taskId: TASK,
  source: "agent" as const,
  entitled: false,
  outOfBudget: null,
  isCreator: true,
  manualTrialSeat: false,
  freeMember: false,
  isOwner: true,
  native: false,
};

describe("taskBillingHoldBanner", () => {
  test("no plan, Agent: the saved copy and Choose a plan back to this task", () => {
    expect(taskBillingHoldBanner(base)).toEqual({
      state: "no_plan",
      title: "Nice work, your task is saved 🎉",
      body: "Our agents are ready to jump in. As soon as you activate a plan, we'll start working on this right away.",
      action: { kind: "choose_plan", to: `/settings/billing?returnTo=%2Ftasks%2F${TASK}` },
      pausedLine: "Messaging opens once your plan is active.",
    });
  });

  test("no Agent plan, Talent: Studio pays the brief, so its creator gets Start task", () => {
    for (const viewer of [{}, { freeMember: true, isOwner: false }, { native: true }]) {
      expect(taskBillingHoldBanner({ ...base, ...viewer, source: "human" })).toMatchObject({
        state: "ready",
        title: "Ready to start",
        action: { kind: "start" },
      });
    }
  });

  test("a Free member who doesn't own the team asks for a plan, in the browser and the app", () => {
    for (const native of [false, true]) {
      expect(taskBillingHoldBanner({ ...base, freeMember: true, isOwner: false, native }).action).toEqual({
        kind: "ask_plan",
        plan: "agent",
      });
    }
  });

  test("the native shell sells nothing: no plan button", () => {
    expect(taskBillingHoldBanner({ ...base, native: true }).action).toEqual({ kind: "none" });
  });

  test("with a plan, the creator gets Start task", () => {
    const ready = taskBillingHoldBanner({ ...base, entitled: true });
    expect(ready).toMatchObject({ state: "ready", title: "Ready to start", action: { kind: "start" } });
    expect(ready.body).toBe("Your prompt is saved. Start it whenever you're ready.");
    // The plan is active: no "once your plan is active" line under the card.
    expect(ready.pausedLine).toBeNull();
    // The native shell still starts it once the account can run.
    expect(taskBillingHoldBanner({ ...base, entitled: true, native: true }).action.kind).toBe("start");
  });

  test("a manual trial seat gets Screen 7 and Start free trial; a paid plan still gets Ready to start", () => {
    expect(taskBillingHoldBanner({ ...base, entitled: true, manualTrialSeat: true })).toEqual({
      state: "ready",
      title: "Nice work, your task is saved 🎉",
      body: "Start your 7-day free trial and our agents will begin right away. No card needed.",
      // No plans link: the trial seat's row has no payer, so a purchase is refused until End runs.
      action: { kind: "start", label: "Start free trial" },
      pausedLine: "Messaging opens once your trial or plan is active.",
    });
    // The native shell gets the same card; it sells nothing either way.
    expect(taskBillingHoldBanner({ ...base, entitled: true, manualTrialSeat: true, native: true }).action).toEqual({
      kind: "start",
      label: "Start free trial",
    });
    const paid = taskBillingHoldBanner({ ...base, entitled: true });
    expect(paid.title).toBe("Ready to start");
    expect(paid.action).toEqual({ kind: "start" });
  });

  // The viewer's own plan says nothing about the creator's: a teammate is only told who starts it.
  test("anyone but the creator is told who starts it, with or without a plan of their own", () => {
    for (const entitled of [false, true]) {
      expect(taskBillingHoldBanner({ ...base, entitled, isCreator: false })).toEqual({
        state: "waiting",
        title: "Waiting to be started",
        body: "Only the person who created this task can start it, once their plan is active.",
        pausedLine: null,
        action: { kind: "none" },
      });
    }
  });
});

function refused(over: Partial<BillingStatus>): BillingStatus {
  return { plan: "team", entitled: false, blockReason: null, hasTeamBudget: false, ...over } as BillingStatus;
}

// The gate holds a first send for a spent budget too: a funded account is never sold a second plan.
describe("a funded account whose budget ran out", () => {
  test("nothing funds the account: the saved copy, not a limit", () => {
    expect(outOfBudget(null)).toBeNull();
    expect(outOfBudget(refused({ plan: "none" }))).toBeNull();
    expect(outOfBudget(refused({ blockReason: "no_plan" }))).toBeNull();
    expect(outOfBudget(refused({ entitled: true }))).toBeNull();
  });

  test("a spent team or member limit points at usage, not at plans", () => {
    for (const blockReason of [
      "team_budget_exhausted",
      "user_monthly_cap_exhausted",
      "personal_budget_exhausted",
      "plan_budget_used",
    ] as const) {
      const banner = taskBillingHoldBanner({ ...base, outOfBudget: outOfBudget(refused({ blockReason })) });
      expect(banner.action).toEqual({ kind: "view_usage", to: "/settings/usage" });
      expect(banner.state).toBe("out_of_budget");
      expect(banner.body).not.toContain("activate a plan");
      expect(banner.pausedLine).toBe("Messaging opens once your budget is available again.");
    }
  });

  test("the team budget an admin set is raised by the owner; the monthly one is topped up", () => {
    expect(outOfBudget(refused({ blockReason: "team_budget_exhausted", hasTeamBudget: true }))?.title).toBe(
      "Your team's budget is used up",
    );
    expect(outOfBudget(refused({ blockReason: "team_budget_exhausted" }))?.title).toBe(
      "Your team is out of budget for this month",
    );
  });

  test("a personal plan's own budget is topped up on billing, back to this task", () => {
    const banner = taskBillingHoldBanner({ ...base, outOfBudget: outOfBudget(refused({ plan: "starter" })) });
    expect(banner.title).toBe("You have used your plan's budget for this month");
    expect(banner.action).toEqual({ kind: "choose_plan", to: `/settings/billing?returnTo=%2Ftasks%2F${TASK}` });
  });

  test("the native shell names the limit and offers nothing", () => {
    const banner = taskBillingHoldBanner({
      ...base,
      native: true,
      outOfBudget: outOfBudget(refused({ blockReason: "user_monthly_cap_exhausted" })),
    });
    expect(banner.body).toBe("Your monthly generation limit has been reached.");
    expect(banner.action).toEqual({ kind: "none" });
  });

  test("a plan that can run again shows Ready to start, whatever ran out before", () => {
    const banner = taskBillingHoldBanner({
      ...base,
      entitled: true,
      outOfBudget: outOfBudget(refused({ blockReason: "team_budget_exhausted" })),
    });
    expect(banner.action.kind).toBe("start");
  });
});

describe("returnTo", () => {
  test("round-trips the held task's path", () => {
    const action = taskBillingHoldBanner(base).action;
    if (action.kind !== "choose_plan") throw new Error("expected Choose a plan");
    const returnTo = new URLSearchParams(action.to.split("?")[1]).get("returnTo");
    expect(heldTaskReturnPath(returnTo)).toBe(`/tasks/${TASK}`);
  });

  test("anything but an in-app task path is ignored", () => {
    for (const value of [
      null,
      "",
      "https://evil.example/tasks/x",
      "//evil.example",
      `/tasks/${TASK}/../../settings`,
      "/settings/billing",
      "/tasks/not-a-uuid",
    ]) {
      expect(heldTaskReturnPath(value)).toBeNull();
    }
  });
});

describe("talentResumeHoldBanner", () => {
  const PLANS = `/settings/billing?returnTo=%2Ftasks%2F${TASK}#plan-step-talent`;
  const TOP_UP = "https://app.awesomic.test/plans?from=studio";
  const resume = {
    taskId: TASK,
    refusal: "no_slot",
    hasTalentPlan: false,
    topUpUrl: TOP_UP,
    freeMember: false,
    isOwner: true,
    planPerMember: true,
    native: false,
  };
  const PAUSED = "Messaging opens once the task is resumed.";

  test("no slot and no Talent plan: activate one, back to this task's Talent step", () => {
    expect(talentResumeHoldBanner(resume)).toEqual({
      state: "no_plan",
      title: "Your task is on hold",
      body: "Activate a Talent plan to resume it. Your talent picks up where they left off.",
      action: { kind: "choose_plan", to: PLANS },
      pausedLine: PAUSED,
    });
  });

  test("no slot with a Talent plan: slots are full, View my tasks or add a plan", () => {
    expect(talentResumeHoldBanner({ ...resume, hasTalentPlan: true })).toEqual({
      state: "slots_full",
      title: "All your task slots are in use",
      body: "Finish or pause another task, or add a Talent plan, then resume this one.",
      action: { kind: "view_tasks", to: "/board", choosePlan: PLANS },
      pausedLine: PAUSED,
    });
  });

  test("the task type isn't on the plan: Choose a plan", () => {
    expect(talentResumeHoldBanner({ ...resume, refusal: "plan_task_type", hasTalentPlan: true })).toEqual({
      state: "no_plan",
      title: "This task type isn't on your plan",
      body: "Move to a Talent plan that includes it, and resume from here.",
      action: { kind: "choose_plan", to: PLANS },
      pausedLine: PAUSED,
    });
  });

  test("balance too low: Top up balance in the previous workspace, and no button without its link", () => {
    expect(talentResumeHoldBanner({ ...resume, refusal: "payg_balance" })).toEqual({
      state: "balance_needed",
      title: "Your balance is too low to resume",
      body: "Top up your balance, and resume from here.",
      action: { kind: "top_up", href: TOP_UP },
      pausedLine: PAUSED,
    });
    // No link was read: the reason alone, with no call to action it can't offer.
    expect(talentResumeHoldBanner({ ...resume, refusal: "payg_balance", topUpUrl: null })).toMatchObject({
      body: "Your balance is too low to resume this task.",
      action: { kind: "none" },
    });
  });

  test("any member asks the owner for a Talent plan while the company has none, in the app too", () => {
    for (const freeMember of [false, true]) {
      for (const native of [false, true]) {
        const banner = talentResumeHoldBanner({ ...resume, freeMember, isOwner: false, native });
        expect(banner?.action).toEqual({ kind: "ask_plan", plan: "talent" });
        expect(banner?.body).toBe(talentResumeHoldBanner(resume)?.body);
      }
    }
  });

  test("a member of a shared-plan team keeps the card: no owner list would see the request", () => {
    const banner = talentResumeHoldBanner({ ...resume, isOwner: false, planPerMember: false });
    expect(banner?.action).toEqual(talentResumeHoldBanner(resume)?.action);
  });

  test("with a Talent plan already on, a Free member asks for the agent plan they lack; a paid member keeps the card", () => {
    const withPlan = [
      { refusal: "no_slot", hasTalentPlan: true },
      { refusal: "plan_task_type", hasTalentPlan: true },
      { refusal: "payg_balance", hasTalentPlan: false },
    ];
    for (const input of withPlan) {
      const free = talentResumeHoldBanner({ ...resume, ...input, freeMember: true, isOwner: false });
      expect(free?.action).toEqual({ kind: "ask_plan", plan: "agent" });
      const paid = talentResumeHoldBanner({ ...resume, ...input, freeMember: false, isOwner: false });
      expect(paid?.action).toEqual(talentResumeHoldBanner({ ...resume, ...input })?.action);
    }
  });

  test("the app sells nothing: same title, a short neutral line, no button", () => {
    const cases = [
      { refusal: "no_slot", hasTalentPlan: false, body: "This task is on hold until a Talent plan is active." },
      { refusal: "no_slot", hasTalentPlan: true, body: "Finish or pause another task, then resume this one." },
      { refusal: "plan_task_type", hasTalentPlan: true, body: "This task type isn't included in your plan." },
      { refusal: "payg_balance", hasTalentPlan: false, body: "Your balance is too low to resume this task." },
    ];
    for (const { body, ...input } of cases) {
      const banner = talentResumeHoldBanner({ ...resume, ...input, native: true });
      expect(banner?.title).toBe(talentResumeHoldBanner({ ...resume, ...input })?.title);
      expect(banner?.body).toBe(body);
      expect(banner?.action).toEqual({ kind: "none" });
    }
  });

  test("Marketplace allows Active: Ready to resume, for anyone who can Resume", () => {
    for (const viewer of [{}, { freeMember: true, isOwner: false }, { native: true }]) {
      expect(talentResumeHoldBanner({ ...resume, ...viewer, refusal: null })).toEqual({
        state: "ready",
        title: "Ready to resume",
        body: "Your plan is active. Resume whenever you're ready.",
        action: { kind: "start" },
        pausedLine: PAUSED,
      });
    }
  });

  test("a refusal that isn't a plan reason gets no card", () => {
    for (const refusal of ["already_there", "finish_flow_required", "something_new"]) {
      expect(talentResumeHoldBanner({ ...resume, refusal })).toBeNull();
    }
  });

  test("Choose a plan's returnTo lands back on the task after checkout", () => {
    const action = talentResumeHoldBanner(resume)?.action;
    if (action?.kind !== "choose_plan") throw new Error("expected Choose a plan");
    const url = new URL(action.to, "https://studio.test");
    expect(url.hash).toBe("#plan-step-talent");
    expect(heldTaskReturnPath(url.searchParams.get("returnTo"))).toBe(`/tasks/${TASK}`);
  });
});
