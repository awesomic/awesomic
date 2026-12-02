import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const awesomicApi = await import("../../api/awesomic");
const { useAwesomicConnectionStore } = await import("../../stores/awesomic-connection-store");
const { AWESOMIC_SKIP_FAILED_COPY, ConnectAwesomicPage } = await import("../../pages/ConnectAwesomicPage");
const { AwesomicConnectionNotice, AWESOMIC_NOT_CONNECTED_COPY } = await import(
  "../../components/awesomic/awesomic-connection-notice"
);

type Connection = Awaited<ReturnType<typeof awesomicApi.getAwesomicConnection>>;

const pending = (overrides: Record<string, unknown> = {}): Connection => ({
  enabled: true,
  awesomicUrl: "https://awesomic.example.test",
  status: "pending",
  canManage: true,
  teamId: null,
  connectedBy: null,
  connectedAt: null,
  lastContentSyncAt: null,
  ...overrides,
});

/** No money, plan or limit copy anywhere in Connect (plan § UX). */
const MONEY_COPY = /\$|credit|price|pricing|limit|\bplan\b|card|billing/;

let root: Root | null = null;
let assigned: string[] = [];

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(window, { location: { assign: (url: string) => assigned.push(url) } });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  assigned = [];
  mock.restore();
  useAwesomicConnectionStore.setState({ connection: null });
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

async function render(entry: string, connection: Connection, element = <ConnectAwesomicPage />) {
  spyOn(awesomicApi, "getAwesomicConnection").mockResolvedValue(connection);
  // The shell reads the store; seeding it keeps these tests independent of the signed-in user.
  useAwesomicConnectionStore.setState({ connection });
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/connect-awesomic" element={<p data-testid="step-route">step</p>} />
          <Route path="/connect-awesomic/test" element={element} />
          <Route
            path="/board"
            element={
              <>
                <AwesomicConnectionNotice />
                <p data-testid="home">home</p>
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    await flush();
  });
  return container;
}

function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`no button ${label}`);
  return act(async () => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
    await flush();
  });
}

const labels = (container: HTMLElement) => [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());

describe("Connect Awesomic step", () => {
  test("a passing pre-flight offers Connect and Continue without Awesomic, with no money copy", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: true });
    const start = spyOn(awesomicApi, "startAwesomicConnect").mockResolvedValue({
      ok: true,
      authorizeUrl: "https://awesomic.example.test/oauth/authorize?x=1",
    });
    const container = await render("/connect-awesomic/test", pending());
    expect(labels(container)).toEqual(["Connect Awesomic", "Continue without Awesomic"]);
    expect(container.textContent?.toLowerCase()).not.toMatch(MONEY_COPY);
    await click(container, "Connect Awesomic");
    expect(start).toHaveBeenCalledWith("/connect-awesomic");
    expect(assigned).toEqual(["https://awesomic.example.test/oauth/authorize?x=1"]);
  });

  test("Continue without Awesomic from a passing pre-flight ends the step without connecting", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: true });
    const start = spyOn(awesomicApi, "startAwesomicConnect");
    const skip = spyOn(awesomicApi, "skipAwesomicConnect").mockResolvedValue(pending({ status: "disconnected" }));
    const container = await render("/connect-awesomic/test", pending());
    await click(container, "Continue without Awesomic");
    expect(skip).toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
    expect(container.textContent).toContain(AWESOMIC_NOT_CONNECTED_COPY);
  });

  test("while the skip saves, Connect can't start a consent that would override it", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: true });
    const start = spyOn(awesomicApi, "startAwesomicConnect").mockResolvedValue({
      ok: true,
      authorizeUrl: "https://awesomic.example.test/oauth/authorize?x=1",
    });
    let saveSkip: (value: ReturnType<typeof pending>) => void = () => {};
    spyOn(awesomicApi, "skipAwesomicConnect").mockReturnValue(
      new Promise((resolve) => {
        saveSkip = resolve;
      }),
    );
    const container = await render("/connect-awesomic/test", pending());
    await click(container, "Continue without Awesomic");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((b) => b.disabled)).toEqual([true, true]);
    await click(container, "Connect Awesomic");
    expect(start).not.toHaveBeenCalled();
    await act(async () => {
      saveSkip(pending({ status: "disconnected" }));
      await flush();
    });
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
    expect(assigned).toEqual([]);
  });

  test("a skip the Studio can't save stays on the step and says so", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: true });
    spyOn(awesomicApi, "skipAwesomicConnect").mockRejectedValue(new Error("offline"));
    const container = await render("/connect-awesomic/test", pending());
    await click(container, "Continue without Awesomic");
    expect(container.querySelector('[data-testid="connect-awesomic-step"]')).not.toBeNull();
    expect(container.textContent).toContain(AWESOMIC_SKIP_FAILED_COPY);
    expect(labels(container)).toEqual(["Connect Awesomic", "Continue without Awesomic"]);
  });

  test("Awesomic unreachable: Try again and Continue without Awesomic", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: false, reason: "unreachable" });
    const skip = spyOn(awesomicApi, "skipAwesomicConnect").mockResolvedValue(pending({ status: "disconnected" }));
    const container = await render("/connect-awesomic/test", pending());
    expect(labels(container)).toEqual(["Try again", "Continue without Awesomic"]);
    expect(container.textContent?.toLowerCase()).not.toMatch(MONEY_COPY);
    await click(container, "Continue without Awesomic");
    expect(skip).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
    expect(container.textContent).toContain(AWESOMIC_NOT_CONNECTED_COPY);
  });

  test("an own URL Awesomic can't redirect to says how to fix it", async () => {
    spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: false, reason: "own_url" });
    const container = await render("/connect-awesomic/test", pending());
    expect(container.textContent).toContain("Connect needs HTTPS or localhost");
    expect(labels(container)).toEqual(["Continue without Awesomic"]);
  });

  test("a cancelled or failed Connect returns with Try again, which re-runs the pre-flight", async () => {
    const preflight = spyOn(awesomicApi, "preflightAwesomic").mockResolvedValue({ ok: true });
    const container = await render("/connect-awesomic/test?awesomic=failed", pending());
    expect(preflight).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Only an owner of an Awesomic team can connect");
    expect(labels(container)).toEqual(["Try again", "Continue without Awesomic"]);
    await click(container, "Try again");
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(labels(container)).toEqual(["Connect Awesomic", "Continue without Awesomic"]);
  });
});

describe("first-run gate and banner", () => {
  test("never forces the admin into the step: the app opens with the banner and a Connect link", async () => {
    const container = await render("/board", pending());
    expect(container.querySelector('[data-testid="step-route"]')).toBeNull();
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
    expect(container.textContent).toContain(AWESOMIC_NOT_CONNECTED_COPY);
    expect(container.querySelector("a")?.textContent).toBe("Connect");
  });

  test("a teammate never sees the step; they see one banner without a Connect link", async () => {
    const container = await render("/board", pending({ canManage: false }));
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
    expect(container.textContent).toContain(AWESOMIC_NOT_CONNECTED_COPY);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent?.toLowerCase()).not.toMatch(MONEY_COPY);
  });

  test("connected, or Awesomic itself: no banner", async () => {
    const connected = await render("/board", pending({ status: "connected" }));
    expect(connected.textContent).not.toContain(AWESOMIC_NOT_CONNECTED_COPY);
    act(() => root?.unmount());
    root = null;
    mock.restore();
    useAwesomicConnectionStore.setState({ connection: null });
    const awesomic = await render("/board", { enabled: false });
    expect(awesomic.textContent).toBe("home");
  });
});
