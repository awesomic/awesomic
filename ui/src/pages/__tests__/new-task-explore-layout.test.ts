import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const source = (...path: string[]) => Bun.file(resolve(import.meta.dir, "..", ...path)).text();

describe("Explore page", () => {
  test("one layout: no separate Explore mode, and signed-out visitors get the Explore title and the top bar", async () => {
    const page = await source("NewTaskPage.tsx");
    expect(page).not.toContain('mode === "explore"');
    // An account with a chat opens Recents for the press; before its first chat the press lands here.
    expect(page).toContain("useNewChatArrival({ scrollToTop, disabled: isMobile, destinationPath: EXPLORE_PATH })");
    expect(page).toContain("export function NewTaskPage() {");
    expect(page).toContain('{user ? greeting : authLoading ? "\\u00A0" : "Explore"}');
    // The sign-in entries are the top bar's "Sign in" and "Start creating", not a button under the title.
    expect(page).toContain("{signedOut ? <SignedOutExploreHeader /> : null}");
    expect(page).not.toContain('<Link to="/login">Sign in</Link>');
  });

  test("the signed-out top bar offers both Sign in and Start creating, each carrying the typed prompt", async () => {
    const header = await source("..", "components", "new-task", "signed-out-explore-header.tsx");
    expect(header).toContain("{SIGN_IN_LABEL}");
    expect(header).toContain("{START_CREATING_LABEL}");
    expect(header).toContain("carryDraft(LOGIN_PATH)");
    expect(header).toContain("carryDraft(SIGNUP_PATH)");
  });

  test("a catalog link scrolls the feed below a phone's status bar, not under it", async () => {
    const page = await source("NewTaskPage.tsx");
    const feed = page.slice(page.indexOf("ref={feedRef}"), page.indexOf("<ExploreCatalog />"));
    expect(feed).toContain("phone:scroll-mt-[var(--app-inset-top)]");
  });

  test("/explore renders the page and /new redirects there with its query", async () => {
    const app = await source("..", "App.tsx");
    expect(app).toContain('<Route path="/explore/*" element={<NewTaskPage />} />');
    expect(app).toContain('<Route path="/new" element={<LegacyNewTaskRedirect />} />');
  });

  test("a prompt written signed out that the address did not carry is taken by the composer once the visitor is in", async () => {
    const page = await source("NewTaskPage.tsx");
    // Only an arrival the sign-up marked takes the stash (see use-start-resume.test.tsx), so a later visit never overwrites a draft.
    expect(page).toContain("useStartResume(user !== null, authLoading, user?.email ?? null);");
  });
});

describe("the sign-in page after 'Account created'", () => {
  test("a tab that only waited for the confirmation link, or adopted another tab's session, goes home and leaves the one-shot stashes to the tab that opened it", async () => {
    const login = await source("LoginPage.tsx");
    const effect = login.slice(
      login.indexOf("if ((registerSuccess || sessionFromOtherTab.current)"),
      login.indexOf("void navigateAfterAuth("),
    );
    expect(effect).toContain("navigate(STUDIO_HOME_PATH, { replace: true });");
  });
});

describe("a Remix that came back through a social sign-in", () => {
  test("the page spends the stashed copy only once the session check is done, as the catalog queues the chip only then", async () => {
    const page = await source("NewTaskPage.tsx");
    expect(page).toContain("if (!authLoading && searchParams.has(TREND_COPY_PARAM)) consumeCloneIntent();");
    const catalog = await Bun.file(new URL("../../components/explore/ExploreCatalog.tsx", import.meta.url)).text();
    expect(catalog).toContain("useTrendCopyParam(sessionSettled);");
  });
});
