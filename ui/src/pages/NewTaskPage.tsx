import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { LowBalanceBanner } from "@/components/billing/LowBalanceBanner";
import { ExploreCatalog } from "@/components/explore/ExploreCatalog";
import { ExploreDetailRoute } from "@/components/explore/ExploreDetailRoute";
import { useCardTilt } from "@/components/gallery/use-card-tilt";
import { NewTaskBackdrop } from "@/components/new-task/new-task-backdrop";
import { NewTaskOnboarding } from "@/components/new-task/new-task-onboarding";
import { NewTaskStarterChips } from "@/components/new-task/new-task-starter-chips";
import { resolveStarterPick } from "@/components/new-task/new-task-starter-pick";
import { AGENT_STARTERS, type NewTaskStarter } from "@/components/new-task/new-task-suggestions";
import { SignedOutExploreHeader } from "@/components/new-task/signed-out-explore-header";
import { useExploreTaskTypePin } from "@/components/new-task/use-explore-task-type-pin";
import { usePrefersReducedMotion } from "@/components/new-task/use-prefers-reduced-motion";
import { useStartResume } from "@/components/new-task/use-start-resume";
import { useNewTaskWelcome } from "@/components/onboarding/use-new-task-welcome";
import { FloatingNewChatComposer } from "@/components/project/floating-new-chat-composer";
import { readStoredPromptDraft } from "@/components/project/new-chat-draft-helpers";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { SETTINGS_SECTION_PARAM, sectionParamForView } from "@/components/settings/account-settings-step";
import { StyleScope, useIsMobile } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAppUpdateAutoReloadScope } from "@/hooks/use-app-update-safety";
import { useBlackFridayPack } from "@/hooks/use-black-friday-pack";
import { useMobileEdgeSwipeBack } from "@/hooks/use-mobile-edge-swipe-back";
import { useNewChatArrival } from "@/hooks/use-new-chat-arrival";
import { useTalentTaskTypes } from "@/hooks/use-talent-task-types";
import { useLoadBillingStatus } from "@/lib/billing/use-load-billing-status";
import { resolveSimBillingStatus } from "@/lib/billing-balance";
import { recordDocsCtaOpened } from "@/lib/docs-attribution";
import { readExploreTalentIntent } from "@/lib/explore-talent-intent";
import { useHumanMatchEnabled } from "@/lib/human-match";
import { leavesSurfaceToFallback, readHistoryIndex } from "@/lib/mobile-history";
import { buildNewTaskGreeting } from "@/lib/new-task-greeting";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import {
  dispatchNewTaskPromptFocus,
  fillAndFocusNewTaskPrompt,
  NEW_TASK_PROMPT_FILL_EVENT,
  readNewTaskPromptFillText,
} from "@/lib/new-task-prompt-events";
import { talentStartersFromCatalog } from "@/lib/talent-task-type-presentation";
import { consumeCloneIntent } from "@/lib/trends-clone-intent";
import { TREND_COPY_PARAM } from "@/lib/trends-url-state";
import { useAuthStore } from "@/stores/auth-store";

// The onboarding "Import memory" action opens the Memory → Import step directly.
const MEMORY_SETTINGS_PATH = `/settings/account?${SETTINGS_SECTION_PARAM}=${sectionParamForView("import")}`;
const NO_STARTERS: readonly NewTaskStarter[] = [];

/** New task and Explore are one page at `/explore`: the hero prompt over the photo, then the catalog. */
export function NewTaskPage() {
  useAppUpdateAutoReloadScope();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const isMobile = useIsMobile();
  const mobileViewport = useMobileViewport();
  const pageRef = useRef<HTMLElement | null>(null);
  const user = useAuthStore((state) => state.user);
  // The session check is still running: neither the greeting nor the signed-out header is known yet.
  const authLoading = useAuthStore((state) => state.isLoading);
  // Known only once the session check settles: a signed-out visitor gets the top bar with "Start creating".
  const signedOut = !user && !authLoading;
  const userName = user?.name;
  const realStatus = useLoadBillingStatus();
  const prefersReducedMotion = usePrefersReducedMotion();
  const feedRef = useRef<HTMLDivElement | null>(null);
  // The still is sized to the hero, not the whole screen: a full-height cover crops the landscape
  // photo to a narrow strip on phones and to bare sky on desktop, while hero-height shows its width.
  // A callback ref, so the observer follows the hero node React actually mounts.
  const [heroHeight, setHeroHeight] = useState<number | null>(null);
  const heroRef = useCallback((hero: HTMLElement | null) => {
    if (!hero || typeof ResizeObserver === "undefined") return;
    const measure = () => setHeroHeight(Math.ceil(hero.getBoundingClientRect().height));
    // Measured once on attach, during commit, so the first painted frame is already hero-sized.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(hero);
    return () => observer.disconnect();
  }, []);
  const exploreExamples = useCallback(() => {
    feedRef.current?.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "start" });
  }, [prefersReducedMotion]);
  const importMemory = useCallback(() => navigate(MEMORY_SETTINGS_PATH), [navigate]);
  const welcome = useNewTaskWelcome({ onExplore: exploreExamples, onImportMemory: importMemory });
  // The welcome stories belong to the page itself, not to an Explore item opened from a shared link.
  const onPageRoot = location.pathname === EXPLORE_PATH;
  const isOnboardingOpen = welcome.open && onPageRoot && user !== null;
  // Arriving on a catalog tab (Skills, Apps, Made with Awesomic) is browsing, not composing.
  const arrivedOnTab = searchParams.has("type");
  const composerTilt = useCardTilt(2.2, 8);
  // Popups portal outside the page, so the Maia select and picker sizes (styles/maia-explore-skills.css) key off <html>.
  useEffect(() => {
    document.documentElement.setAttribute("data-explore-page", "");
    return () => document.documentElement.removeAttribute("data-explore-page");
  }, []);

  useEffect(() => {
    void recordDocsCtaOpened(searchParams);
  }, [searchParams]);

  // A Remix that arrived in the link (after a social sign-in, which never ran the resume) is spent:
  // the copy of it kept for the resume must not queue the same project at the next sign-in. Only once the
  // session check is done: until then the link is the one copy left that the catalog has not queued yet.
  useEffect(() => {
    if (!authLoading && searchParams.has(TREND_COPY_PARAM)) consumeCloneIntent();
  }, [authLoading, searchParams]);

  useStartResume(user !== null, authLoading, user?.email ?? null);

  // Skip leaves the prompt visible but unfocused; Explore and Memory move the user elsewhere.
  const skipPromptAutofocus =
    welcome.outcome === "skip" || welcome.outcome === "explore" || welcome.outcome === "memory";
  // A "New chat" press or a launcher tab brings an account with no chat yet here (it opens Recents once
  // there is one): back to the top with the prompt focused. Back from an Explore item or an in-page URL
  // change (search, tab) keeps the user's place.
  const scrollToTop = useCallback(() => pageRef.current?.scrollTo({ top: 0 }), []);
  useNewChatArrival({ scrollToTop, disabled: isMobile, destinationPath: EXPLORE_PATH });
  // biome-ignore lint/correctness/useExhaustiveDependencies: arrival only — a link to a catalog tab lands on that tab.
  useEffect(() => {
    if (arrivedOnTab) feedRef.current?.scrollIntoView({ block: "start" });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: where the user arrived decides it; closing an item must not refocus.
  useEffect(() => {
    // An Explore item opened over the page keeps focus; so does a catalog tab the user came to browse.
    if (!onPageRoot || arrivedOnTab || isMobile || isOnboardingOpen || skipPromptAutofocus) return;
    const t = window.setTimeout(() => {
      dispatchNewTaskPromptFocus();
    }, 100);
    return () => window.clearTimeout(t);
  }, [isMobile, isOnboardingOpen, skipPromptAutofocus]);

  const status = resolveSimBillingStatus(realStatus, new URLSearchParams(window.location.search), import.meta.env.DEV);
  const greeting = useMemo(() => buildNewTaskGreeting(userName, new Date()), [userName]);
  // Mirrors the composer's Agent/Human switch; the composer stays its owner.
  const [composerMode, setComposerMode] = useState<TaskResponsibility>("agent");
  const [teamHumanAvailable, setTeamHumanAvailable] = useState(false);
  // Arriving from a Black Friday activation: the pack's task. The Marketplace appends the pack scope to the brief.
  const blackFridayPack = useBlackFridayPack(searchParams.toString());
  const humanMatchEnabled = useHumanMatchEnabled();
  const showTalentStarters = composerMode === "human" && humanMatchEnabled && teamHumanAvailable;
  // The task type the next Talent brief is pinned to: set by a Talent badge, cleared when the mode
  // changes or the prompt is emptied. A sent brief leaves the page with it.
  const [pinnedTaskTypeId, setPinnedTaskTypeId] = useState<string | null>(null);
  // The starter badge whose prompt fills the composer; cleared with the pin.
  const [selectedStarterId, setSelectedStarterId] = useState<string | null>(null);
  // The prompt the picked badge filled in: a re-pick only empties the composer while its saved
  // draft still matches this untouched template.
  const pickedPromptRef = useRef<string | null>(null);
  const clearStarter = useCallback(() => {
    pickedPromptRef.current = null;
    setPinnedTaskTypeId(null);
    setSelectedStarterId(null);
  }, []);
  const changeComposerMode = useCallback(
    (mode: TaskResponsibility) => {
      setComposerMode(mode);
      clearStarter();
    },
    [clearStarter],
  );
  const unpinWhenPromptEmptied = useCallback(
    (event: FormEvent<HTMLDivElement>) => {
      const editor = event.target;
      // A link's pin filled no template, so emptying the prompt does not abandon it.
      if (
        pickedPromptRef.current !== null &&
        editor instanceof HTMLElement &&
        editor.matches("[data-prompt-composer-editor]") &&
        !editor.textContent?.trim()
      ) {
        clearStarter();
      }
    },
    [clearStarter],
  );
  // Another source filling the prompt (an Explore "Try asking" row) replaces the badge's template.
  useEffect(() => {
    const unpinOnOtherFill = (event: Event) => {
      const text = readNewTaskPromptFillText(event);
      if (pickedPromptRef.current !== null && text !== pickedPromptRef.current) clearStarter();
    };
    window.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, unpinOnOtherFill);
    return () => window.removeEventListener(NEW_TASK_PROMPT_FILL_EVENT, unpinOnOtherFill);
  }, [clearStarter]);
  // Read once Human is first picked; any failure or a client who cannot order shows no Talent badges.
  const talentTaskTypes = useTalentTaskTypes(showTalentStarters);
  const talentStarters = useMemo(
    () => (talentTaskTypes.data?.canSubmit ? talentStartersFromCatalog(talentTaskTypes.data.taskTypes) : NO_STARTERS),
    [talentTaskTypes.data],
  );
  // A Match Now link (`?task_type=`) arrives with its type already chosen: pinned and shown pressed,
  // without filling the badge's template over a draft.
  const linkTaskTypeSlug = useMemo(() => readExploreTalentIntent(searchParams).taskTypeSlug, [searchParams]);
  const pinFromLink = useCallback(
    (taskTypeId: string) => {
      setPinnedTaskTypeId(taskTypeId);
      setSelectedStarterId(talentStarters.find((starter) => starter.taskTypeId === taskTypeId)?.id ?? null);
    },
    [talentStarters],
  );
  useExploreTaskTypePin({
    taskTypeSlug: linkTaskTypeSlug,
    // Only a catalog the client can order from: otherwise the pin would ride along unseen.
    taskTypes: talentTaskTypes.data?.canSubmit ? talentTaskTypes.data.taskTypes : undefined,
    pin: pinFromLink,
  });
  const handleSuggestion = useCallback(
    (starter: NewTaskStarter) => {
      const pick = resolveStarterPick({
        starterId: starter.id,
        selectedStarterId,
        pickedPrompt: pickedPromptRef.current,
        currentPrompt: readStoredPromptDraft(user?.id ?? null),
      });
      if (!pick.selected) {
        clearStarter();
        if (pick.fill === "empty") fillAndFocusNewTaskPrompt("");
        return;
      }
      pickedPromptRef.current = starter.prompt;
      setSelectedStarterId(starter.id);
      setPinnedTaskTypeId(starter.taskTypeId ?? null);
      fillAndFocusNewTaskPrompt(starter.prompt);
    },
    [clearStarter, selectedStarterId, user?.id],
  );
  // Reached from a chat's "+", from the tab bar or from a project: a phone
  // expects the same edge swipe every other pushed surface answers to. A cold
  // launch straight onto /new has nothing to pop, so the gesture stays off. A
  // replaced entry swaps out the "default" key, so the exit still checks the
  // history index and goes to Recents rather than out of the app.
  const leaveNewTask = useCallback(() => {
    if (leavesSurfaceToFallback({ locationKey: location.key, historyIndex: readHistoryIndex() })) {
      navigate("/recents", { viewTransition: true });
      return;
    }
    navigate(-1);
  }, [location.key, navigate]);
  useMobileEdgeSwipeBack({
    enabled: mobileViewport && location.key !== "default" && !isOnboardingOpen,
    targetRef: pageRef,
    onBack: leaveNewTask,
  });

  return (
    <main ref={pageRef} className="style-mira @container-[size] grid h-app-screen w-full overflow-y-auto bg-background">
      <div
        className="sticky top-0 z-0 col-start-1 row-start-1 h-[100cqh] w-full self-start overflow-hidden"
        style={heroHeight ? { height: heroHeight } : undefined}
      >
        <NewTaskBackdrop />
      </div>
      {/* The photo shows only behind the hero: the feed below sits on the page background and sizes the grid row. */}
      <div className="relative z-10 col-start-1 row-start-1 flex min-h-[100cqh] w-full min-w-0 flex-col">
        {signedOut ? <SignedOutExploreHeader /> : null}
        <div>
          <section ref={heroRef} aria-labelledby="new-task-heading">
            {/* NewTaskBackdrop pins the photo's sky to the heading line at 7.5rem; keep it in step with pt-24 and the heading size.
                The gutters never drop under the side insets: a phone held sideways is past `sm`, and its
                Dynamic Island (~60px) is wider than the 40px gutter. The column narrows to the bottom nav's
                width wherever the nav is a centred column (a wide phone shell, a Pro Max held sideways),
                so the composer's edges line up with the tab bar below.
                A short phone screen — any phone held sideways, or the iPhone Duo's cover screen held upright
                (`phone-cover`) — tightens the space around the heading, which otherwise leaves
                the catalog below entirely off screen. */}
            <div
              className={cn(
                "mx-auto flex w-full max-w-6xl justify-center pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] pt-[calc(var(--app-inset-top)+2.75rem)] pb-10 phone:pb-5 sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))] not-phone:pt-24 not-phone:pb-16 phone-landscape:pt-[calc(var(--app-inset-top)+1rem)] phone-landscape:pb-3 phone-cover:pt-[calc(var(--app-inset-top)+1rem)] phone-cover:pb-3",
                // The signed-out top bar takes the first row, so the heading starts below it on a phone.
                signedOut &&
                  "phone:pt-[calc(var(--app-inset-top)+5rem)] phone-landscape:pt-[calc(var(--app-inset-top)+4rem)] phone-cover:pt-[calc(var(--app-inset-top)+4rem)]",
              )}
            >
              {/* 896px past the phone, as on Recents, so Maia's 36px composer toolbar stays on one row. */}
              <div className="flex w-full max-w-3xl flex-col items-center not-phone:max-w-4xl phone-wide:max-w-xl phone-landscape-wide:max-w-2xl">
                <h1
                  id="new-task-heading"
                  // Whole-pixel line height on phones (30px × leading-tight is 37.5px): a half-pixel offset
                  // below it put the composer's top border between device pixels, and iOS dropped it.
                  // A short phone screen (see the hero above) sets it a size down, still on whole pixels.
                  className="mb-5 text-center font-heading text-3xl font-semibold leading-tight text-foreground phone:leading-9.5 sm:text-4xl phone-landscape:mb-3 phone-landscape:text-2xl phone-landscape:leading-8 phone-cover:mb-3 phone-cover:text-2xl phone-cover:leading-8"
                >
                  {/* Nothing named until the session check settles, so neither a greeting nor "Explore" flashes. */}
                  {user ? greeting : authLoading ? "\u00A0" : "Explore"}
                </h1>
                <NewTaskStarterChips
                  key={showTalentStarters ? "human" : "agent"}
                  items={showTalentStarters ? talentStarters : AGENT_STARTERS}
                  collapsible={showTalentStarters}
                  selectedStarterId={selectedStarterId}
                  onPick={handleSuggestion}
                />
                {/* Past the phone the prompt field matches Recents' Maia composer; phones and the rest
                    of Explore stay Mira. */}
                <StyleScope style={isMobile ? "mira" : "maia"}>
                  <div
                    ref={composerTilt.ref}
                    data-new-task-prompt-reveal
                    className={cn("relative z-10 w-full phone:mt-1", !isMobile && "style-maia new-task-tilt-surface")}
                    onPointerMove={isMobile ? undefined : composerTilt.onPointerMove}
                    onPointerLeave={isMobile ? undefined : composerTilt.onPointerLeave}
                    onInput={unpinWhenPromptEmptied}
                  >
                    <FloatingNewChatComposer
                      inline
                      ariaLabel="Start a new task"
                      notice={<LowBalanceBanner statusOverride={status} />}
                      onPhoto
                      onResponsibilityChange={changeComposerMode}
                      onTalentAvailabilityChange={setTeamHumanAvailable}
                      pinnedTaskTypeId={pinnedTaskTypeId}
                      packTask={blackFridayPack?.packTask ?? null}
                    />
                  </div>
                </StyleScope>
              </div>
            </div>
          </section>
        </div>
        {/* A catalog link and "Explore examples" scroll the feed to the top of the screen; on a
            phone that is under the status bar, so the scroll stops the top inset short of it. */}
        <div
          ref={feedRef}
          className="flex-1 bg-background pb-[calc(var(--app-inset-bottom)+4.5rem)] phone:scroll-mt-[var(--app-inset-top)] not-phone:pb-0"
        >
          <ExploreCatalog />
        </div>
        <ExploreDetailRoute />
      </div>
      <NewTaskOnboarding open={isOnboardingOpen} onFinish={welcome.finish} />
    </main>
  );
}
