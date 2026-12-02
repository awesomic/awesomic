import { describe, expect, it } from "bun:test";
import { ApiError } from "../api/client";
import type { ModelAccess } from "../api/model-access";
import { canRunOfferedModel, decideBeforeSend, isRouteRefusal, switchCandidates } from "./connect-before-send";

function admin(models: ModelAccess["models"], status: ModelAccess["status"] = "ready"): ModelAccess {
  return { status, canManage: true, models, keys: [], subscriptions: { claude: true, codex: true } };
}

const CANDIDATES = ["claude-sonnet-5-5", "gpt-6.1-terra", "claude-opus-5-5"];

describe("decideBeforeSend", () => {
  it("sends when access is unknown: the server stays the authority", () => {
    expect(decideBeforeSend({ access: null, selectedModel: "gpt-6.1-terra", candidateModels: CANDIDATES })).toEqual({
      kind: "send",
    });
  });

  it("opens the sheet for an admin when nothing can run, and asks a member to find an admin", () => {
    expect(
      decideBeforeSend({ access: admin([], "none"), selectedModel: "gpt-6.1-terra", candidateModels: CANDIDATES }),
    ).toEqual({ kind: "connect" });
    expect(
      decideBeforeSend({
        access: { status: "none", canManage: false },
        selectedModel: "gpt-6.1-terra",
        candidateModels: CANDIDATES,
      }),
    ).toEqual({ kind: "ask_admin" });
  });

  it("sends a member's ready prompt as picked (members get no model list)", () => {
    expect(
      decideBeforeSend({
        access: { status: "ready", canManage: false },
        selectedModel: "gpt-6.1-terra",
        candidateModels: CANDIDATES,
      }),
    ).toEqual({ kind: "send" });
  });

  it("switches to the first offered model that runs when the pick can't", () => {
    const access = admin([
      { id: "gpt-6.1-terra", provider: "codex", runnable: false },
      { id: "claude-sonnet-5-5", provider: "claude", runnable: true },
      { id: "claude-opus-5-5", provider: "claude", runnable: true },
    ]);
    expect(decideBeforeSend({ access, selectedModel: "gpt-6.1-terra", candidateModels: CANDIDATES })).toEqual({
      kind: "switch",
      model: "claude-sonnet-5-5",
    });
  });

  it("keeps a runnable or unlisted pick", () => {
    const access = admin([
      { id: "gpt-6.1-terra", provider: "codex", runnable: true },
      { id: "claude-sonnet-5-5", provider: "claude", runnable: false },
    ]);
    expect(decideBeforeSend({ access, selectedModel: "gpt-6.1-terra", candidateModels: CANDIDATES }).kind).toBe("send");
    expect(decideBeforeSend({ access, selectedModel: "cursor/composer-2.5", candidateModels: CANDIDATES }).kind).toBe(
      "send",
    );
  });

  it("opens the sheet (or asks an admin) when the server is ready but no offered model runs", () => {
    // An OpenRouter key alone: models this edition does not offer run, the composer's do not.
    const models = [
      { id: "gpt-6.1-terra", provider: "codex", runnable: false },
      { id: "claude-sonnet-5-5", provider: "claude", runnable: false },
      { id: "z-ai/glm-5.3", provider: "opencode", runnable: true },
    ] as const;
    const input = { selectedModel: "gpt-6.1-terra", candidateModels: CANDIDATES };
    expect(decideBeforeSend({ ...input, access: admin([...models]) })).toEqual({ kind: "connect" });
    expect(decideBeforeSend({ ...input, access: { status: "ready", canManage: false, models: [...models] } })).toEqual({
      kind: "ask_admin",
    });
  });
});

describe("canRunOfferedModel", () => {
  const offered = ["gpt-6.1-terra", "claude-sonnet-5-5"];
  it("counts only offered models in an admin's list", () => {
    expect(canRunOfferedModel(admin([{ id: "z-ai/glm-5.3", provider: "opencode", runnable: true }]), offered)).toBe(
      false,
    );
    expect(canRunOfferedModel(admin([{ id: "claude-sonnet-5-5", provider: "claude", runnable: true }]), offered)).toBe(
      true,
    );
  });
  it("takes a member's answer at its word, and nothing known as not ready", () => {
    expect(canRunOfferedModel({ status: "ready", canManage: false }, offered)).toBe(true);
    expect(canRunOfferedModel({ status: "none", canManage: false }, offered)).toBe(false);
    expect(canRunOfferedModel(null, offered)).toBe(false);
  });
});

describe("switchCandidates", () => {
  it("puts each provider's default first and skips locked trial rows", () => {
    const groups = [
      {
        provider: "claude",
        rows: [
          { option: { id: "claude-fable-5-2" }, locked: true },
          { option: { id: "claude-opus-5-5" }, locked: false },
          { option: { id: "claude-sonnet-5-5" }, locked: false },
        ],
      },
      { provider: "codex", rows: [{ option: { id: "gpt-6.1-terra" }, locked: false }] },
    ];
    const defaults: Record<string, string> = { claude: "claude-sonnet-5-5", codex: "gpt-6.1-terra" };
    expect(switchCandidates(groups, (provider) => defaults[provider] ?? "")).toEqual([
      "claude-sonnet-5-5",
      "gpt-6.1-terra",
      "claude-opus-5-5",
    ]);
  });
});

describe("isRouteRefusal", () => {
  it("recognises the worker's refusal and nothing else", () => {
    expect(isRouteRefusal(new ApiError({ status: 503, body: { code: "ROUTE_UNAVAILABLE", message: "x" } }))).toBe(true);
    expect(isRouteRefusal(new ApiError({ status: 503, body: { code: "OTHER" } }))).toBe(false);
    expect(isRouteRefusal(new Error("ROUTE_UNAVAILABLE"))).toBe(false);
  });
});
