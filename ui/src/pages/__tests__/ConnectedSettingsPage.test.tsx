import { describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

mock.module("@/components/settings/SettingsBackButton", () => ({ SettingsBackButton: () => null }));

const { ConnectedSettingsPage } = await import("../ConnectedSettingsPage");

describe("ConnectedSettingsPage", () => {
  test("mounts the personal Connected list", () => {
    const html = renderToString(
      <MemoryRouter>
        <ConnectedSettingsPage />
      </MemoryRouter>,
    );
    expect(html).toContain("Connected apps and skills");
    expect(html).toContain("Apps and skills only you use");
    expect(html).toContain("Search connected items");
    expect(html).toContain("Browse apps");
  });

  test("main is its own scroll container", () => {
    const html = renderToString(
      <MemoryRouter>
        <ConnectedSettingsPage />
      </MemoryRouter>,
    );
    const main = html.match(/<main class="([^"]*)"/)?.[1].split(" ") ?? [];
    expect(main).toContain("h-app-screen");
    expect(main).toContain("overflow-y-auto");
  });
});
