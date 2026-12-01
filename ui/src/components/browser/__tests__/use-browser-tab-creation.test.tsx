import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { browserTabPath } from "../../../lib/browser-contract";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { useBrowserStore } from "../browser-store";
import { useBrowserTabCreation } from "../use-browser-tab-creation";
import { type FetchStub, type MountedDom, mountDom, settle, stubFetch, wireTab } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const PLACEHOLDER = "22222222-2222-4222-8222-222222222222";
const REAL = "33333333-3333-4333-8333-333333333333";

let latest: ReturnType<typeof useBrowserTabCreation> | null = null;
let pathname = "";

function Harness() {
  latest = useBrowserTabCreation({ projectId: P, tabId: PLACEHOLDER, ready: true });
  pathname = useLocation().pathname;
  return null;
}

describe("creating a tab the person asked for", () => {
  let dom: MountedDom;
  let api: FetchStub | null = null;

  beforeEach(() => {
    dom = mountDom();
    latest = null;
    useBrowserStore.setState({
      tabs: {},
      projectTabs: {},
      gone: {},
      pending: { [PLACEHOLDER]: { projectId: P, url: "https://example.com/" } },
    });
  });

  afterEach(async () => {
    await dom.unmount();
    api?.restore();
    api = null;
  });

  test("Try again after a failed creation really creates the tab again", async () => {
    let fail = true;
    api = stubFetch(() => (fail ? { status: 500, body: { message: "boom" } } : { tab: wireTab(REAL) }));
    await dom.render(
      <MemoryRouter initialEntries={[browserTabPath(P, PLACEHOLDER)]}>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`POST /projects/${P}/browser/tabs`]);
    expect(latest?.failed).toBe(true);

    const firstStart = latest?.startedAt ?? 0;
    // The starting panel's clock does not move on a re-render.
    await dom.render(
      <MemoryRouter initialEntries={[browserTabPath(P, PLACEHOLDER)]}>
        <Harness />
      </MemoryRouter>,
    );
    expect(latest?.startedAt).toBe(firstStart);

    fail = false;
    await new Promise((resolve) => setTimeout(resolve, 2));
    await act(async () => latest?.retry());
    await settle();

    expect(api.calls).toHaveLength(2);
    expect(latest?.failed).toBe(false);
    expect(latest?.startedAt).toBeGreaterThan(firstStart);
    expect(useBrowserStore.getState().pending[PLACEHOLDER]).toBeUndefined();
    expect(useBrowserStore.getState().tabs[REAL]?.url).toBe("https://example.com/");
    expect(pathname).toBe(browserTabPath(P, REAL));
  });

  test("an address Awesomic keeps out of the browser names its host instead of a start failure", async () => {
    useBrowserStore.setState({
      pending: { [PLACEHOLDER]: { projectId: P, url: "https://demo.sites.example.com/x" } },
    });
    api = stubFetch(() => ({
      status: 403,
      body: { code: "browser_address_blocked", message: "Awesomic keeps this address out of the browser." },
    }));
    await dom.render(
      <MemoryRouter initialEntries={[browserTabPath(P, PLACEHOLDER)]}>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    expect(latest?.failed).toBe(true);
    expect(latest?.blocked).toBe("demo.sites.example.com");
  });

  test("a tab closed while it was being created is closed on the computer too", async () => {
    let answerCreate: () => void = () => undefined;
    const created = new Promise<void>((resolve) => {
      answerCreate = resolve;
    });
    api = stubFetch(async (call) => {
      if (call.method !== "POST") return {};
      await created;
      return { tab: wireTab(REAL) };
    });
    await dom.render(
      <MemoryRouter initialEntries={[browserTabPath(P, PLACEHOLDER)]}>
        <Harness />
      </MemoryRouter>,
    );
    // The person closes the placeholder before the computer answers.
    await act(async () => useBrowserStore.getState().setPending(PLACEHOLDER, null));
    answerCreate();
    await settle();
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST /projects/${P}/browser/tabs`,
      `DELETE /projects/${P}/browser/tabs/${REAL}`,
    ]);
    expect(useBrowserStore.getState().gone[REAL]).toBe(true);
    expect(pathname).toBe(browserTabPath(P, PLACEHOLDER));
  });
});
