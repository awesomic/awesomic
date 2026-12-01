/**
 * Team Settings → Team Logo. Renders the real panel and auth store; the image
 * encoder and the upload request are replaced so a test decides when the
 * upload finishes and which team the admin is in at that moment.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TeamSettings } from "@/api/teams";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

let finishUpload: ((logoUrl: string) => void) | null = null;
const uploadTeamLogoMock = mock(
  (_blob: Blob) =>
    new Promise<{ logoUrl: string }>((resolve) => {
      finishUpload = (logoUrl) => resolve({ logoUrl });
    }),
);
const realTeamsApi = { ...(await import("@/api/teams")) };
mock.module("@/api/teams", () => ({
  ...realTeamsApi,
  uploadTeamLogo: uploadTeamLogoMock,
  deleteTeamLogo: mock(async () => ({ logoUrl: null })),
}));
const realResize = { ...(await import("@/utils/resize-image")) };
const fitTeamLogoMock = mock(async (file: File | Blob) => {
  // The size guard runs before any decoding, so the real function answers it without a canvas.
  if (file.size > realResize.MAX_TEAM_LOGO_SOURCE_BYTES) return realResize.fitTeamLogo(file);
  return new Blob(["png"], { type: "image/png" });
});
mock.module("@/utils/resize-image", () => ({ ...realResize, fitTeamLogo: fitTeamLogoMock }));

const { useAuthStore } = await import("@/stores/auth-store");
const { TeamLogoPanel } = await import("../TeamLogoPanel");

const SETTINGS = {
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
  logoUrl: null,
  humanMatch: false,
  teamBudget: null,
  newMemberBudgetUsd: null,
} satisfies TeamSettings;

function owner(teamId: string, teamLogoUrl: string | null = null) {
  return {
    id: "user-1",
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    role: "user" as const,
    teamId,
    teamName: teamId === "team-1" ? "Acme" : "Other",
    teamRole: "owner" as const,
    teamLogoUrl,
  };
}

let root: Root | null = null;
let container: HTMLElement;
let testWindow: Window & typeof globalThis;

function Harness() {
  const [settings, setSettings] = useState<TeamSettings | null>(SETTINGS);
  return <TeamLogoPanel settings={settings} onSettingsChange={setSettings} />;
}

async function render() {
  const dom = setupLinkedomDocument();
  container = dom.container;
  testWindow = dom.window;
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
}

async function settle() {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

async function pickFile(file: File) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("missing file input");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new testWindow.Event("change", { bubbles: true }));
  });
  await settle();
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  finishUpload = null;
  uploadTeamLogoMock.mockClear();
  useAuthStore.setState({ user: null } as never);
});

describe("TeamLogoPanel", () => {
  test("a finished upload brands the admin's own shell and the preview", async () => {
    useAuthStore.setState({ user: owner("team-1") } as never);
    await render();

    await pickFile(new File(["x"], "logo.png", { type: "image/png" }));
    expect(uploadTeamLogoMock).toHaveBeenCalledTimes(1);
    expect(uploadTeamLogoMock.mock.calls[0]?.[0].type).toBe("image/png");

    await act(async () => finishUpload?.("/api/teams/team-1/logo?v=2"));
    await settle();
    expect(useAuthStore.getState().user?.teamLogoUrl).toBe("/api/teams/team-1/logo?v=2");
    expect(container.querySelector('img[alt="Team logo"]')?.getAttribute("src")).toBe("/api/teams/team-1/logo?v=2");
  });

  test("an upload that finishes after the admin switched teams does not brand the new team", async () => {
    useAuthStore.setState({ user: owner("team-1") } as never);
    await render();

    await pickFile(new File(["x"], "logo.png", { type: "image/png" }));
    useAuthStore.setState({ user: owner("team-2", "/api/teams/team-2/logo?v=9") } as never);
    await act(async () => finishUpload?.("/api/teams/team-1/logo?v=2"));
    await settle();

    expect(useAuthStore.getState().user?.teamLogoUrl).toBe("/api/teams/team-2/logo?v=9");
  });

  test("a source photo over 20 MB is refused with a clear message, before any upload", async () => {
    useAuthStore.setState({ user: owner("team-1") } as never);
    await render();

    const huge = new File([new Uint8Array(realResize.MAX_TEAM_LOGO_SOURCE_BYTES + 1)], "photo.jpg", {
      type: "image/jpeg",
    });
    await pickFile(huge);

    expect(uploadTeamLogoMock).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This image is over 20 MB. Choose a smaller file.",
    );
  });
});
