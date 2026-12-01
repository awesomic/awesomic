import { beforeEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills, makeStorage } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  bindPendingStartToEmail,
  buildExploreResumePath,
  buildSignInPath,
  buildStartCreatingPath,
  clearSignedOutStarts,
  consumePendingStartPrompt,
  destinationPath,
  peekPendingStartNonce,
  peekPendingStartPrompt,
  readStartResume,
  startCreating,
  takePendingStartPrompt,
  stashPendingStartPrompt,
  withPendingStartLanding,
  withRemixResume,
} = await import("../signed-out-start");

describe("buildStartCreatingPath", () => {
  test("goes to plain sign-up when nothing was typed", () => {
    expect(buildStartCreatingPath("")).toBe("/signup");
    expect(buildStartCreatingPath("   \n ")).toBe("/signup");
    expect(buildStartCreatingPath(null)).toBe("/signup");
    expect(buildStartCreatingPath(undefined)).toBe("/signup");
  });

  test("carries the trimmed prompt in the query", () => {
    expect(buildStartCreatingPath("  Landing page for my app  ")).toBe(
      "/signup?prompt=Landing%20page%20for%20my%20app",
    );
  });

  test("keeps line breaks, non-Latin text and reserved characters intact", () => {
    const prompt = "Лендинг & Pricing #1\n- 100% готово?";
    const path = buildStartCreatingPath(prompt);
    expect(path.startsWith("/signup?prompt=")).toBe(true);
    expect(new URLSearchParams(path.slice("/signup?".length)).get("prompt")).toBe(prompt);
  });

  test("leaves an over-long prompt to the stored draft instead of the URL", () => {
    expect(buildStartCreatingPath("a".repeat(5000))).toContain("?prompt=");
    expect(buildStartCreatingPath("a".repeat(7000))).toBe("/signup");
    // Encoded length counts: 3000 Cyrillic letters are 12000 characters on the wire.
    expect(buildStartCreatingPath("я".repeat(3000))).toBe("/signup");
  });
});

describe("buildSignInPath", () => {
  test("opens the sign-in page, with the prompt only when one was typed and fits", () => {
    expect(buildSignInPath(null)).toBe("/login");
    expect(buildSignInPath("   ")).toBe("/login");
    expect(buildSignInPath("  Landing page  ")).toBe("/login?prompt=Landing%20page");
    expect(buildSignInPath("a".repeat(7000))).toBe("/login");
  });
});

describe("start creating with a return path", () => {
  test("a Match Now link's Explore address rides along after the prompt", () => {
    expect(buildStartCreatingPath("Hi there", "/signup", { returnTo: "/explore?task_type=mobile-app" })).toBe(
      "/signup?prompt=Hi%20there&returnTo=%2Fexplore%3Ftask_type%3Dmobile-app",
    );
    expect(buildSignInPath(null, { returnTo: "/explore?task_type=mobile-app" })).toBe(
      "/login?returnTo=%2Fexplore%3Ftask_type%3Dmobile-app",
    );
  });

  test("no return path keeps today's address", () => {
    expect(buildStartCreatingPath("Hi", "/signup", { returnTo: null })).toBe("/signup?prompt=Hi");
  });
});

describe("buildExploreResumePath", () => {
  test("a Remix goes through the Trends link, which keeps the whole query", () => {
    expect(buildExploreResumePath({ copy: "item-1" })).toBe("/trends?copy=item-1");
    expect(buildExploreResumePath({ copy: "item-1", prompt: "Make it greener" })).toBe(
      "/trends?copy=item-1&prompt=Make+it+greener",
    );
  });

  test("a waiting prompt adds the marker, naming its stash, that lets Explore's composer take it", () => {
    expect(buildExploreResumePath({ resume: "n-1" })).toBe("/explore?resume=n-1");
    expect(buildExploreResumePath({ copy: "item-1", resume: "n-1" })).toBe("/trends?copy=item-1&resume=n-1");
    expect(readStartResume(new URLSearchParams("resume=n-1"))).toBe("n-1");
    expect(readStartResume(new URLSearchParams("resume="))).toBeNull();
    expect(readStartResume(new URLSearchParams())).toBeNull();
  });

  test("a prompt alone opens Explore with it; nothing opens plain Explore", () => {
    expect(buildExploreResumePath({ prompt: "Make it greener" })).toBe("/explore?prompt=Make%20it%20greener");
    expect(buildExploreResumePath({})).toBe("/explore");
  });
});

describe("withRemixResume", () => {
  test("the studio root and the new-task page make room for the Remix, keeping their prompt", () => {
    expect(withRemixResume("/", "item-1")).toBe("/trends?copy=item-1");
    expect(withRemixResume("/explore?prompt=Hello", "item-1")).toBe("/trends?copy=item-1&prompt=Hello");
  });

  test("a page the visitor was sent to sign in for stays where it is", () => {
    expect(withRemixResume("/oauth/authorize?client_id=x", "item-1")).toBe("/oauth/authorize?client_id=x");
    expect(withRemixResume("/settings/billing", "item-1")).toBe("/settings/billing");
  });

  test("the marker on a social sign-in's fixed path survives the Remix rewrite", () => {
    expect(withRemixResume("/explore?resume=n-1", "item-1")).toBe("/trends?copy=item-1&resume=n-1");
  });

  test("without a Remix the destination is untouched", () => {
    expect(withRemixResume("/explore?prompt=Hello", null)).toBe("/explore?prompt=Hello");
  });
});

describe("pending start prompt stash", () => {
  beforeEach(() => {
    installStoragePolyfills();
  });

  test("is read once and only while it is fresh", () => {
    stashPendingStartPrompt("  Pitch deck  ");
    expect(consumePendingStartPrompt()).toBe("Pitch deck");
    expect(consumePendingStartPrompt()).toBeNull();
    localStorage.setItem("somic.pending_start_prompt", JSON.stringify({ prompt: "old", expiresAt: Date.now() - 1 }));
    expect(consumePendingStartPrompt()).toBeNull();
  });

  test("ignores an empty prompt and a malformed stash", () => {
    stashPendingStartPrompt("   ");
    expect(consumePendingStartPrompt()).toBeNull();
    localStorage.setItem("somic.pending_start_prompt", "not-json");
    expect(consumePendingStartPrompt()).toBeNull();
  });

  test("with browser storage unavailable nothing throws and nothing is remembered", () => {
    const blocked = () => {
      throw new Error("storage is unavailable");
    };
    const storage = { getItem: blocked, setItem: blocked, removeItem: blocked } as unknown as Storage;
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    try {
      expect(() => stashPendingStartPrompt("Pitch deck")).not.toThrow();
      expect(peekPendingStartPrompt()).toBeNull();
      expect(peekPendingStartNonce()).toBeNull();
      expect(consumePendingStartPrompt()).toBeNull();
      expect(() => clearSignedOutStarts()).not.toThrow();
      // The address still carries the prompt, so the sign-up trip works without the stash.
      expect(buildStartCreatingPath("Pitch deck")).toBe("/signup?prompt=Pitch%20deck");
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
    }
  });

  test("a new start with nothing typed drops the older prompt, so an erased one never comes back after sign-up", () => {
    stashPendingStartPrompt("Prompt A");
    expect(peekPendingStartPrompt()).toBe("Prompt A");
    stashPendingStartPrompt("   ");
    expect(peekPendingStartPrompt()).toBeNull();
    expect(consumePendingStartPrompt()).toBeNull();
  });

  test("a new start with another prompt replaces the older one and its marker", () => {
    stashPendingStartPrompt("Prompt A");
    const first = peekPendingStartNonce();
    stashPendingStartPrompt("Prompt B");
    expect(peekPendingStartPrompt()).toBe("Prompt B");
    expect(peekPendingStartNonce()).not.toBe(first);
  });
});

describe("a plain start replaces the whole pending action", () => {
  beforeEach(() => {
    installStoragePolyfills();
  });

  test("an abandoned Remix does not follow an unrelated prompt through sign-up", async () => {
    const { stashCloneIntent, peekCloneIntent } = await import("../trends-clone-intent");
    const { navigateAfterAuth } = await import("../resume-clone-intent");
    stashCloneIntent({ id: "abandoned-remix", title: "Abandoned" });
    const paths: string[] = [];
    startCreating(((path: string) => paths.push(path)) as never, "An unrelated prompt");
    expect(peekCloneIntent()).toBeNull();
    expect(peekPendingStartPrompt()).toBe("An unrelated prompt");
    const landed: string[] = [];
    await navigateAfterAuth(((path: string) => landed.push(path)) as never, "/");
    expect(landed[0]).not.toContain("abandoned-remix");
    expect(landed[0]).toContain("resume=");
  });

  test("the Remix entry point keeps the project it just chose", async () => {
    const { stashCloneIntent, peekCloneIntent } = await import("../trends-clone-intent");
    stashCloneIntent({ id: "chosen", title: "Chosen" });
    startCreating((() => undefined) as never, "Draft", undefined, { keepRemix: true });
    expect(peekCloneIntent()?.itemId).toBe("chosen");
    expect(peekPendingStartPrompt()).toBe("Draft");
  });
});

describe("pending start prompt: peek and clear", () => {
  beforeEach(() => {
    installStoragePolyfills();
  });

  test("peek reads without clearing, so the auth page can show it and the landing page still takes it", () => {
    stashPendingStartPrompt("Pitch deck");
    expect(peekPendingStartPrompt()).toBe("Pitch deck");
    expect(peekPendingStartPrompt()).toBe("Pitch deck");
    expect(consumePendingStartPrompt()).toBe("Pitch deck");
    expect(peekPendingStartPrompt()).toBeNull();
  });

  test("signing out drops both stashes", () => {
    stashPendingStartPrompt("Pitch deck");
    localStorage.setItem(
      "somic.trends_clone_intent",
      JSON.stringify({ itemId: "item-1", expiresAt: Date.now() + 60_000 }),
    );
    clearSignedOutStarts();
    expect(peekPendingStartPrompt()).toBeNull();
    expect(localStorage.getItem("somic.trends_clone_intent")).toBeNull();
  });
});

describe("pending start prompt: nonce", () => {
  beforeEach(() => {
    installStoragePolyfills();
  });

  test("each stash has its own nonce, and only that nonce takes it", () => {
    stashPendingStartPrompt("First");
    const first = peekPendingStartNonce();
    expect(first).toBeTruthy();
    expect(takePendingStartPrompt("another-nonce")).toBeNull();
    expect(peekPendingStartPrompt()).toBe("First");
    expect(takePendingStartPrompt(first ?? "")).toBe("First");
    expect(takePendingStartPrompt(first ?? "")).toBeNull();
    stashPendingStartPrompt("Second");
    expect(peekPendingStartNonce()).not.toBe(first);
    expect(takePendingStartPrompt(first ?? "")).toBeNull();
    expect(peekPendingStartPrompt()).toBe("Second");
  });

  test("a stash from before nonces, or a malformed one, reads as nothing waiting", () => {
    localStorage.setItem(
      "somic.pending_start_prompt",
      JSON.stringify({ prompt: "old", expiresAt: Date.now() + 60_000 }),
    );
    expect(peekPendingStartNonce()).toBeNull();
    expect(peekPendingStartPrompt()).toBeNull();
  });
});

describe("withPendingStartLanding", () => {
  test("a waiting prompt turns the studio root into a marked Explore, and marks Explore itself", () => {
    expect(withPendingStartLanding("/", "n-1")).toBe("/explore?resume=n-1");
    expect(withPendingStartLanding("/explore?prompt=Hi", "n-1")).toBe("/explore?prompt=Hi&resume=n-1");
  });

  test("the legacy new-task paths count as Explore", () => {
    expect(withPendingStartLanding("/new?prompt=Hi", "n-1")).toBe("/new?prompt=Hi&resume=n-1");
    expect(withRemixResume("/new-task", "item-1")).toBe("/trends?copy=item-1");
  });

  test("with nothing waiting, or on a page the visitor asked for, the destination is untouched", () => {
    expect(withPendingStartLanding("/", null)).toBe("/");
    expect(withPendingStartLanding("/settings/billing", "n-1")).toBe("/settings/billing");
  });
});

describe("destinationPath", () => {
  test("is the path without query or hash", () => {
    expect(destinationPath("/explore?prompt=a#b")).toBe("/explore");
    expect(destinationPath("/")).toBe("/");
  });
});

describe("a stash waits for the person who made it", () => {
  /** Another tab: its own sessionStorage, the same localStorage. */
  const openAnotherTab = () => {
    (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = makeStorage();
  };

  beforeEach(() => {
    installStoragePolyfills();
  });

  test("the tab that made it shows, resumes and takes it", () => {
    stashPendingStartPrompt("Pitch deck");
    const nonce = peekPendingStartNonce();
    expect(peekPendingStartPrompt()).toBe("Pitch deck");
    expect(takePendingStartPrompt(nonce ?? "")).toBe("Pitch deck");
  });

  test("another tab, or the next visitor, finds nothing: it is not shown, marked or taken", () => {
    stashPendingStartPrompt("Pitch deck");
    const nonce = peekPendingStartNonce();
    openAnotherTab();
    expect(peekPendingStartPrompt()).toBeNull();
    expect(peekPendingStartNonce("someone.else@person.test")).toBeNull();
    expect(takePendingStartPrompt(nonce ?? "", "someone.else@person.test")).toBeNull();
    expect(takePendingStartPrompt(nonce ?? "")).toBeNull();
  });

  test("the account whose email the sign-up form named takes it from a fresh tab, once", () => {
    stashPendingStartPrompt("Pitch deck");
    const nonce = peekPendingStartNonce();
    bindPendingStartToEmail("  New@Person.test ");
    openAnotherTab();
    expect(peekPendingStartNonce("new@person.test")).toBe(nonce);
    expect(peekPendingStartNonce("other@person.test")).toBeNull();
    expect(takePendingStartPrompt(nonce ?? "", "other@person.test")).toBeNull();
    expect(takePendingStartPrompt(nonce ?? "", "NEW@person.test")).toBe("Pitch deck");
    expect(takePendingStartPrompt(nonce ?? "", "new@person.test")).toBeNull();
  });

  test("naming an email changes nothing for a tab that did not make the stash, or when nothing waits", () => {
    bindPendingStartToEmail("new@person.test");
    expect(peekPendingStartNonce("new@person.test")).toBeNull();
    stashPendingStartPrompt("Pitch deck");
    openAnotherTab();
    bindPendingStartToEmail("attacker@person.test");
    expect(peekPendingStartNonce("attacker@person.test")).toBeNull();
  });

  test("signing out drops the stash and this tab's claim", () => {
    stashPendingStartPrompt("Pitch deck");
    clearSignedOutStarts();
    expect(peekPendingStartPrompt()).toBeNull();
    expect(peekPendingStartNonce()).toBeNull();
  });
});
