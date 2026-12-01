import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";

// `auth-store` reads localStorage while it is being imported, so both it and a
// DOM have to exist before the component module is pulled in — hence the
// dynamic imports below, the same shape ModelAvailabilitySection.test.tsx uses.
const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => {
    storage.clear();
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const { window: testWindow } = parseHTML("<!doctype html><html></html>");
Object.assign(globalThis, { window: testWindow, document: testWindow.document });

const { AGENT_MODEL_OPTIONS } = await import("../../../lib/agent-models");
const { IMAGE_MODELS } = await import("../../../lib/image-models");
const { VIDEO_MODELS } = await import("../../../lib/video-models");
const { TooltipProvider } = await import("../../ui");
const { ALLOWLIST_REFRESH_FAILED, TeamModelAllowlistPanel } = await import("../TeamModelAllowlistPanel");
const { useAuthStore } = await import("../../../stores/auth-store");
type TeamSettings = import("../../../api/teams").TeamSettings;

const BASE: TeamSettings = {
  id: "team-1",
  name: "Acme",
  slug: "acme",
  domainAllowlist: [],
  joinCode: null,
  maxUsagePerUserMonthlyUsd: null,
  allowedAgentModels: null,
  allowedImageModels: null,
  allowedVideoModels: null,
  createdAt: "2026-09-15T00:00:00Z",
  humanMatch: false,
  teamBudget: null,
  newMemberBudgetUsd: null,
};

function render(settings: TeamSettings | null): string {
  return renderToString(
    <TooltipProvider>
      <TeamModelAllowlistPanel settings={settings} onSettingsChange={() => {}} />
    </TooltipProvider>,
  );
}

/**
 * Visible copy only.
 *
 * React's server renderer splits interpolated text with `<!-- -->` markers, so
 * asserting a sentence against raw HTML fails for a reason that has nothing to
 * do with what a person reads.
 */
function text(settings: TeamSettings | null): string {
  return render(settings)
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Switches actually rendered disabled, not the Tailwind `disabled:` classes. */
function disabledSwitchCount(settings: TeamSettings | null): number {
  return render(settings).match(/role="switch"[^>]*\sdisabled=""/g)?.length ?? 0;
}

describe("TeamModelAllowlistPanel", () => {
  test("says all models are allowed AND that this is the default, not a choice someone made", () => {
    const copy = text(BASE);
    expect(copy).toContain("All models allowed.");
    expect(copy).toContain("This is the default");
    // An unrestricted team has nothing to reset, so no clearing control.
    expect(copy).not.toContain("Allow all models");
  });

  test("counts the allowed models once the owner has restricted them", () => {
    const copy = text({ ...BASE, allowedAgentModels: ["gpt-5.5"] });
    expect(copy).toContain(`1 of ${AGENT_MODEL_OPTIONS.length} models allowed.`);
    expect(copy).toContain("Allow all models");
    expect(copy).not.toContain("All models allowed.");
  });

  test("says an allowed model the catalog retired is kept rather than silently dropped", () => {
    expect(text({ ...BASE, allowedAgentModels: ["gpt-5.5", "retired/model"] })).toContain(
      "1 more you allowed is no longer offered and stays saved",
    );
  });

  test("shows the successor of a retired allowed model as allowed, as admission treats it", () => {
    // An owner who allowed Opus 5 before it retired sees Opus 5.5 on, not off.
    const copy = text({ ...BASE, allowedAgentModels: ["gpt-5.5", "claude-opus-5"] });
    expect(copy).toContain(`2 of ${AGENT_MODEL_OPTIONS.length} models allowed.`);
    // Opus 5.5's row stands for the old entry, so it is not counted as a separate retired one.
    expect(copy).not.toContain("no longer offered");
  });

  test("renders every catalog model as its own switch", () => {
    const html = render(BASE);
    for (const option of AGENT_MODEL_OPTIONS) {
      expect(html).toContain(`aria-label="Allow ${option.label}"`);
    }
  });

  test("disables the last allowed switch instead of letting it read back as no restriction", () => {
    // An empty allowlist is not storable, and clicking here would otherwise
    // mean the opposite of what it looks like.
    expect(disabledSwitchCount({ ...BASE, allowedAgentModels: ["gpt-5.5"] })).toBe(1);
    // Two allowed: neither is the last one, so nothing is guarded.
    expect(disabledSwitchCount({ ...BASE, allowedAgentModels: ["gpt-5.5", "claude-opus-5"] })).toBe(0);
    // Unrestricted: every switch is on and none is guarded.
    expect(disabledSwitchCount(BASE)).toBe(0);
  });

  test("falls back to the permissive copy before settings have loaded", () => {
    expect(text(null)).toContain("All models allowed.");
  });

  test("renders an Image and a Video section with every media model as its own switch", () => {
    const html = render(BASE);
    for (const model of IMAGE_MODELS) expect(html).toContain(`aria-label="Allow ${model.name}"`);
    for (const model of VIDEO_MODELS) expect(html).toContain(`aria-label="Allow ${model.name}"`);
  });

  test("counts each media category against its own catalog", () => {
    const copy = text({ ...BASE, allowedImageModels: [IMAGE_MODELS[0].id] });
    expect(copy).toContain(`1 of ${IMAGE_MODELS.length} allowed`);
    // Video was never restricted, so it stays permissive and says so.
    expect(copy).toContain("All allowed");
  });

  /**
   * The regression this whole section exists to prevent.
   *
   * With one shared floor, the last IMAGE model could be switched off while a
   * text model kept the combined count above one. That list would save as
   * empty, the server stores empty as NULL, and NULL reads back as "no
   * restriction" — so the control would silently disarm itself for images while
   * still looking restricted in the panel.
   */
  test("guards the last switch PER CATEGORY, not across all three lists", () => {
    // One image model left, text unrestricted: exactly the image switch is
    // guarded. A shared floor would guard nothing here, because the text
    // catalog alone keeps the total well above one.
    expect(disabledSwitchCount({ ...BASE, allowedImageModels: [IMAGE_MODELS[0].id] })).toBe(1);
    // One in each media category plus one text model: three independent floors,
    // three guarded switches.
    expect(
      disabledSwitchCount({
        ...BASE,
        allowedAgentModels: ["gpt-5.5"],
        allowedImageModels: [IMAGE_MODELS[0].id],
        allowedVideoModels: [VIDEO_MODELS[0].id],
      }),
    ).toBe(3);
    // Two allowed in a category: neither is the last one there.
    expect(disabledSwitchCount({ ...BASE, allowedImageModels: [IMAGE_MODELS[0].id, IMAGE_MODELS[1].id] })).toBe(0);
  });

  test("offers the clearing control when only a media category is restricted", () => {
    // The button says "allow all models"; a team restricted only on video still
    // has something to clear, and hiding it would strand that owner.
    expect(text({ ...BASE, allowedVideoModels: [VIDEO_MODELS[0].id] })).toContain("Allow all models");
  });
});

describe("TeamModelAllowlistPanel save", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    useAuthStore.setState({ user: null });
  });

  test("refreshes the signed-in user from /auth/me, not from the saved team list", async () => {
    // The store holds this person's list — the team's narrowed by their own —
    // which only the server computes; the PATCH answer is the team-wide list.
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      // Radix switches check `instanceof HTMLFormElement` on mount.
      HTMLFormElement: window.HTMLFormElement,
      navigator: window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const [first, second] = AGENT_MODEL_OPTIONS.map((option) => option.id);
    const me = {
      id: "owner-1",
      email: "o@example.com",
      name: "Owner",
      role: "user",
      avatar_url: null,
      team_id: "team-1",
      team_name: "Acme",
      team_role: "owner",
      team_allowed_agent_models: [first],
    };
    useAuthStore.setState({ user: { ...me, teamAllowedAgentModels: null } as never });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const body = String(input).includes("/auth/me")
        ? { user: me }
        : { team: { ...BASE, allowed_agent_models: [first, second] } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const host = window.document.getElementById("root") as unknown as Element;
    const root = createRoot(host);
    act(() =>
      root.render(
        <TooltipProvider>
          <TeamModelAllowlistPanel settings={{ ...BASE, allowedAgentModels: [first] }} onSettingsChange={() => {}} />
        </TooltipProvider>,
      ),
    );
    const allowAll = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Allow all models"));
    await act(async () => {
      (allowAll as unknown as HTMLButtonElement).click();
      for (let tick = 0; tick < 20 && !useAuthStore.getState().user?.teamAllowedAgentModels; tick++) {
        await Bun.sleep(5);
      }
    });

    expect(useAuthStore.getState().user?.teamAllowedAgentModels).toEqual([first]);
    act(() => root.unmount());
  });

  test("says so when the save landed but the /auth/me refresh failed", async () => {
    // The store keeps the old list until the next /auth/me, so Your
    // subscriptions would keep offering a provider the owner just blocked.
    // A 404 because the client already retries a 5xx three times with backoff;
    // this asserts what happens once the refresh has finally failed.
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      HTMLFormElement: window.HTMLFormElement,
      navigator: window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const [first] = AGENT_MODEL_OPTIONS.map((option) => option.id);
    useAuthStore.setState({ user: { id: "owner-1", teamAllowedAgentModels: null } as never });
    let meCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/auth/me")) {
        meCalls++;
        return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ team: { ...BASE, allowed_agent_models: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const host = window.document.getElementById("root") as unknown as Element;
    const root = createRoot(host);
    act(() =>
      root.render(
        <TooltipProvider>
          <TeamModelAllowlistPanel settings={{ ...BASE, allowedAgentModels: [first] }} onSettingsChange={() => {}} />
        </TooltipProvider>,
      ),
    );
    const allowAll = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Allow all models"));
    await act(async () => {
      (allowAll as unknown as HTMLButtonElement).click();
      for (let tick = 0; tick < 20 && !host.textContent?.includes(ALLOWLIST_REFRESH_FAILED); tick++) {
        await Bun.sleep(5);
      }
    });

    expect(meCalls).toBe(1);
    expect(host.textContent).toContain(ALLOWLIST_REFRESH_FAILED);
    act(() => root.unmount());
  });
});
