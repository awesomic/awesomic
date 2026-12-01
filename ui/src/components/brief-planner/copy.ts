/** Every string the planning step shows (AWE-243, #4710), so a copy review is a one-file change. */
export const BRIEF_COPY = {
  /** The talent's read-only copy of the client's plan (Bring a Talent). */
  clientLabel: "Client",
  readOnlyNote: "The client's request and planning so far. Prompt the Agent below to pick it up.",
  planning: "Planning",
  /** The planning line while the planner works, then once it has decided. */
  reading: "Reading your request",
  writingPlan: "Writing the plan",
  planned: "Planned",
  noQuestions: "no questions",
  /** The opening line above the question card. */
  oneQuestion: "One quick question before I start, so the first version lands.",
  someQuestions: (count: number) =>
    `A few quick questions before I start (${count}), so the first version lands. Skip anytime.`,
  /** The question card, in place of the composer. */
  ofTotal: (index: number, total: number) => `${index} of ${total}`,
  baseLayer: "base",
  playbookLayer: (taskType: string) => `${taskType} playbook`,
  recommended: "Recommended",
  ownAnswer: "Or type your own answer",
  ownLink: "Or paste a link",
  useAnswer: "Use",
  back: "Back",
  next: "Next",
  seeBrief: "See the brief",
  skipQuestions: "Skip questions",
  noWebsiteYet: "I don't have a website yet",
  /** The client basics (#4876). */
  ownName: "Type the name",
  aboutPlaceholder: "A few lines about it, in your own words",
  aboutHints: "You could mention",
  anythingToAdd: "Here's what your site says. Anything to add?",
  /** Your brief. */
  yourBrief: "Your brief",
  briefReady: "ready",
  briefSkipped: "questions skipped",
  briefIntro: "Here is what I understood. Check it, then I'll build.",
  briefSkippedIntro: "I'll build from your request as written and fill gaps with sensible defaults.",
  deliverable: "Deliverable",
  deliverableFallback: "Something else",
  thePlan: "The plan",
  buildIt: "Build it",
  adjustAnswers: "Adjust answers",
  nothingRuns: "Nothing runs until you choose.",
  buildStarted: "Build started",
  /** The build is on its way, or was interrupted before it went out. */
  building: "Your brief is being built. If nothing happens, you can build it again.",
  buildAgain: "Build it again",
  /** Straight to build: the request had everything the planner needed. */
  straightToBuild: "Your request has everything I need, so I'm starting right away.",
  seeThePlan: "See the plan I'm following",
  /** Planning failed: the server's sentence, then the two choices. */
  failedHeading: "Planning didn't finish",
  tryAgain: "Try again",
  buildFromRequest: "Build from my request",
  /** The planner was switched off while the plan was open. */
  switchedOffHeading: "The planner was switched off",
  switchedOff: "It asks nothing more. Your request can go out now, with what you've told it so far.",
  sendMyRequest: "Send my request",
  showQuestions: "Show questions",
  hideQuestions: "Hide questions",
  /** The brand the planner found (AWE-244). */
  brandCard: "Your brand",
  brandHeading: "We found your brand",
  brandLooking: "Looking up your site…",
  /** Why there is no brand: the card says what happened, and the planner moves on. */
  brandNotFound: "We couldn't find a brand on that site — we'll go on without one.",
  brandBlocked: "That address isn't one we can open — we'll go on without a brand.",
  brandTimeout: "That site took too long to answer — we'll go on without a brand.",
  brandError: "We couldn't reach that site — we'll go on without a brand.",
  brandSaved: "Using your saved brand.",
  brandUse: "Use this brand",
  brandColors: "Brand colours",
  /** The swatches of a palette the planner proposed ("Pick for me", #4879). */
  proposedColors: "Proposed colours",
  noteLabel: "Note for the build",
  /** A site whose role nobody said yet (#4462). */
  siteQuestion: "Is this your brand's website or a reference?",
  siteOwn: "My brand",
  siteReference: "Reference",
  savedBrandKept: "Your saved brand stays active. This site is kept as context:",
} as const;
