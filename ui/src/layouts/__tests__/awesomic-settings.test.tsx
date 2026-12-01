import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const awesomicApi = await import("../../api/awesomic");
const { useAwesomicConnectionStore } = await import("../../stores/awesomic-connection-store");
const { AwesomicSettingsPage } = await import("../../pages/AwesomicSettingsPage");

type Connection = Awaited<ReturnType<typeof awesomicApi.getAwesomicConnection>>;

const connected: Connection = {
  enabled: true,
  awesomicUrl: "https://awesomic.example.test",
  status: "connected",
  canManage: true,
  stepRequired: false,
  teamId: "2d8e4f60-91ab-4c3d-b7e5-5f0a1c2d3e4f",
  connectedBy: { name: "Olena", email: "olena@example.test" },
  connectedAt: "2026-10-15T08:00:00.000Z",
  lastContentSyncAt: null,
};

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  useAwesomicConnectionStore.setState({ connection: null });
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

async function render(connection: Connection): Promise<HTMLElement> {
  spyOn(awesomicApi, "getAwesomicConnection").mockResolvedValue(connection);
  spyOn(awesomicApi, "getStudioVersion").mockResolvedValue("1.4.0");
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/settings/awesomic"]}>
        <Routes>
          <Route path="/settings/awesomic" element={<AwesomicSettingsPage />} />
          <Route path="/settings" element={<p data-testid="settings-index">settings</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await flush();
  });
  return container;
}

describe("Settings → Awesomic", () => {
  test("shows status, account, team, last sync and the version line, with no money copy", async () => {
    const container = await render(connected);
    const text = container.textContent ?? "";
    expect(text).toContain("Connected");
    expect(text).toContain("olena@example.test");
    expect(text).toContain(connected.teamId ?? "");
    expect(text).toContain("Last content sync");
    expect(container.querySelector('[data-testid="awesomic-version"]')?.textContent).toBe("Awesomic 1.4.0");
    expect(text.toLowerCase()).not.toMatch(/\$|credit|price|limit|\bplan\b|billing/);
  });

  test("Disconnect asks the server and shows the result", async () => {
    const disconnect = spyOn(awesomicApi, "disconnectAwesomic").mockResolvedValue({
      ...connected,
      status: "disconnected",
      teamId: null,
      connectedBy: null,
      connectedAt: null,
    });
    const container = await render(connected);
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Disconnect");
    await act(async () => {
      button?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await flush();
    });
    expect(disconnect).toHaveBeenCalled();
    expect(container.textContent).toContain("Not connected");
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain("Connect Awesomic");
  });

  test("a teammate, or Awesomic itself, has no Awesomic settings", async () => {
    const container = await render({ ...connected, canManage: false });
    expect(container.querySelector('[data-testid="settings-index"]')).not.toBeNull();
  });
});
