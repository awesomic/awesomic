import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import { toast } from "sonner";
import { ApiError } from "../../../api/client";
import type { KeychainEntry, KeychainEntryInput, KeychainScopeType } from "../../../api/keychain";
import {
  buttonByText,
  flush,
  inputByLabel,
  radioByLabel,
  setupKeychainDom,
  submitForm,
  toggleByText,
  typeInto,
} from "./keychain-test-dom";

const toastSuccess = spyOn(toast, "success").mockImplementation(() => "");
const { AddKeychainEntrySheet } = await import("../AddKeychainEntrySheet");
const {
  KEYCHAIN_NAME_RULE,
  KEYCHAIN_PERSONAL_READABLE_REASON,
  KEYCHAIN_SHARED_SUFFIX_RULE,
  keychainErrorMessage,
  keychainNameMessage,
} = await import("../keychain-errors");

const FAKE_STRIPE = "sk_test_FAKEfake0000fake0000";
const FAKE_ANTHROPIC = "sk-ant-FAKEfake0000fake0000";
const SEALED = "Agent uses it without seeing it (recommended)";
const READABLE = "Agent can read it";

type SaveCall = { scope: KeychainScopeType; name: string; input: KeychainEntryInput };

function savedEntry(scope: KeychainScopeType, name: string): KeychainEntry {
  return {
    id: `id-${name}`,
    scopeType: scope,
    scopeId: "scope-id",
    name,
    maskedTail: null,
    description: null,
    sealed: false,
    sealedHost: null,
    sealedHeader: null,
    updatedBy: null,
    updatedByName: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

let root: Root | null = null;

async function renderSheet(
  options: {
    initialName?: string | null;
    failOn?: (call: SaveCall) => unknown;
    onDiscard?: (entry: KeychainEntry) => Promise<void>;
    savedNames?: string[];
  } = {},
) {
  const dom = setupKeychainDom();
  root = dom.root;
  const saves: SaveCall[] = [];
  const closes: boolean[] = [];
  const onSave = mock(async (scope: KeychainScopeType, name: string, input: KeychainEntryInput) => {
    const call = { scope, name, input };
    saves.push(call);
    const failure = options.failOn?.(call);
    if (failure) throw failure;
    return savedEntry(scope, name);
  });
  act(() => {
    root?.render(
      <AddKeychainEntrySheet
        open
        onOpenChange={(open) => closes.push(open)}
        scopes={[
          { scope: "project", writable: true },
          { scope: "user", writable: true },
          { scope: "team", writable: true },
        ]}
        defaultScope="project"
        initialName={options.initialName ?? null}
        replacing={null}
        sealedInUse={0}
        onSave={onSave}
        onDiscard={options.onDiscard ?? (async () => undefined)}
        isSaved={(_scope, name) => options.savedNames?.includes(name) ?? false}
      />,
    );
  });
  await flush();
  return { body: dom.body, saves, closes };
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  toastSuccess.mockClear();
});

afterAll(() => {
  toastSuccess.mockRestore();
});

describe("AddKeychainEntrySheet", () => {
  test("a pasted Stripe key fills the name and host and defaults to This project, hidden from the agent", async () => {
    const { body, saves, closes } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), FAKE_STRIPE);

    expect(inputByLabel(body, "Value").getAttribute("type")).toBe("password");
    expect(inputByLabel(body, "Name").value).toBe("STRIPE_KEY");
    expect(inputByLabel(body, "API host").value).toBe("api.stripe.com");
    expect(toggleByText(body, "This project").getAttribute("data-state")).toBe("on");
    expect(radioByLabel(body, SEALED).getAttribute("data-state")).toBe("checked");
    expect(body.textContent).toContain("Added to requests to api.stripe.com from any chat in this project.");

    await submitForm(body);
    expect(saves).toEqual([
      {
        scope: "project",
        name: "STRIPE_KEY",
        input: {
          value: FAKE_STRIPE,
          description: null,
          sealed: true,
          sealedHost: "api.stripe.com",
          sealedHeader: "authorization",
        },
      },
    ]);
    expect(closes).toEqual([false]);
    expect(toastSuccess).toHaveBeenCalledWith("STRIPE_KEY saved");
  });

  test("an Anthropic key is proposed as MY_ANTHROPIC_API_KEY with no host, so it defaults to readable", async () => {
    const { body, saves } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), FAKE_ANTHROPIC);

    expect(inputByLabel(body, "Name").value).toBe("MY_ANTHROPIC_API_KEY");
    expect(body.textContent).toContain("ANTHROPIC_API_KEY is used by the agent's engine");
    expect(inputByLabel(body, "API host").value).toBe("");
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");

    await submitForm(body);
    expect(saves[0]?.input).toMatchObject({ sealed: false });
  });

  test("an OpenAI key is proposed as MY_OPENAI_API_KEY, and a typed reserved-prefix name gets the one-click rename", async () => {
    const { body, saves } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), "sk-proj-FAKEfake0000fake0000");
    expect(inputByLabel(body, "Name").value).toBe("MY_OPENAI_API_KEY");
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");
    expect(body.textContent).toContain(
      "OPENAI_API_KEY is used by the agent's engine, so this key is saved as MY_OPENAI_API_KEY.",
    );

    typeInto(inputByLabel(body, "Name"), "NODE_ENV_SECRET");
    await submitForm(body);
    expect(saves).toEqual([]);
    expect(body.textContent).toContain(
      "This name is used by the agent's engine and would be overridden — use MY_NODE_ENV_SECRET",
    );
    act(() => buttonByText(body, "Use MY_NODE_ENV_SECRET").click());
    expect(inputByLabel(body, "Name").value).toBe("MY_NODE_ENV_SECRET");
  });

  test("a Linear key gets its name but no host, so it defaults to readable with the reason", async () => {
    const { body } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), "lin_api_FAKEfake0000fake0000");
    expect(inputByLabel(body, "Name").value).toBe("LINEAR_API_KEY");
    expect(inputByLabel(body, "API host").value).toBe("");
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");
    expect(body.textContent).toContain("Add the API host above to keep it hidden from the agent.");
  });

  test("Just me forces a readable key and says why", async () => {
    const { body, saves } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), FAKE_STRIPE);
    act(() => toggleByText(body, "Just me").click());

    expect(body.textContent).toContain(KEYCHAIN_PERSONAL_READABLE_REASON);
    expect(radioByLabel(body, SEALED).hasAttribute("disabled")).toBe(true);
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");

    await submitForm(body);
    expect(saves[0]).toMatchObject({ scope: "user", input: { sealed: false, sealedHost: null, sealedHeader: null } });
  });

  test("an unknown key without a host can only be readable", async () => {
    const { body } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), "plain-FAKE-value-0000");
    expect(inputByLabel(body, "Name").value).toBe("");
    expect(body.textContent).toContain("Add the API host above to keep it hidden from the agent.");
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");
  });

  test("the server's engine-name refusal shows the rename as one click", async () => {
    const refusal = new ApiError({
      status: 400,
      body: { code: "engine_reserved_name", suggested_name: "MY_CUSTOM_ENGINE_KEY" },
    });
    const { body, saves, closes } = await renderSheet({ failOn: () => refusal });
    typeInto(inputByLabel(body, "Value"), FAKE_STRIPE);
    typeInto(inputByLabel(body, "Name"), "CUSTOM_ENGINE_KEY");
    await submitForm(body);

    expect(body.textContent).toContain(
      "This name is used by the agent's engine and would be overridden — use MY_CUSTOM_ENGINE_KEY",
    );
    expect(closes).toEqual([]);
    act(() => buttonByText(body, "Use MY_CUSTOM_ENGINE_KEY").click());
    expect(inputByLabel(body, "Name").value).toBe("MY_CUSTOM_ENGINE_KEY");
    expect(saves).toHaveLength(1);
  });

  test("a login saves two readable keys and removes the first when the second fails", async () => {
    const discarded: string[] = [];
    const { body, saves, closes } = await renderSheet({
      failOn: (call) =>
        call.name.endsWith("_PASSWORD") ? new ApiError({ status: 400, body: { code: "value_too_short" } }) : null,
      onDiscard: async (entry) => {
        discarded.push(entry.name);
      },
    });
    act(() => buttonByText(body, "Add a login instead").click());
    typeInto(inputByLabel(body, "Label"), "Stripe dashboard");
    typeInto(inputByLabel(body, "Username"), "ann@example.com");
    typeInto(inputByLabel(body, "Password"), "short");
    typeInto(inputByLabel(body, "Site URL"), "https://dashboard.example.com");
    await submitForm(body);

    expect(saves.map((call) => [call.name, call.input.sealed, call.input.description])).toEqual([
      ["STRIPE_DASHBOARD_USERNAME", false, "Login for https://dashboard.example.com"],
      ["STRIPE_DASHBOARD_PASSWORD", false, "Login for https://dashboard.example.com"],
    ]);
    expect(discarded).toEqual(["STRIPE_DASHBOARD_USERNAME"]);
    expect(body.textContent).toContain("Keys need at least 12 characters.");
    expect(closes).toEqual([]);
  });

  test("a login replacing a saved username keeps it when the password save fails", async () => {
    const discarded: string[] = [];
    const { body, saves } = await renderSheet({
      savedNames: ["STRIPE_DASHBOARD_USERNAME"],
      failOn: (call) =>
        call.name.endsWith("_PASSWORD") ? new ApiError({ status: 400, body: { code: "value_too_short" } }) : null,
      onDiscard: async (entry) => {
        discarded.push(entry.name);
      },
    });
    act(() => buttonByText(body, "Add a login instead").click());
    typeInto(inputByLabel(body, "Label"), "Stripe dashboard");
    typeInto(inputByLabel(body, "Username"), "ann@example.com");
    typeInto(inputByLabel(body, "Password"), "short");
    await submitForm(body);

    expect(saves.map((call) => call.name)).toEqual(["STRIPE_DASHBOARD_USERNAME", "STRIPE_DASHBOARD_PASSWORD"]);
    expect(discarded).toEqual([]);
    expect(body.textContent).toContain("Keys need at least 12 characters.");
  });

  test("a shared key's name needs a credential suffix, checked live; a personal key does not", async () => {
    const { body, saves } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), "plain-FAKE-value-0000");
    typeInto(inputByLabel(body, "Name"), "STRIPE");
    expect(body.textContent).toContain(KEYCHAIN_SHARED_SUFFIX_RULE);
    await submitForm(body);
    expect(saves).toEqual([]);
    expect(body.textContent?.split(KEYCHAIN_SHARED_SUFFIX_RULE).length).toBe(2);

    act(() => toggleByText(body, "Team").click());
    expect(body.textContent).toContain(KEYCHAIN_SHARED_SUFFIX_RULE);
    act(() => toggleByText(body, "Just me").click());
    expect(body.textContent).not.toContain(KEYCHAIN_SHARED_SUFFIX_RULE);

    act(() => toggleByText(body, "This project").click());
    typeInto(inputByLabel(body, "Name"), "STRIPE_KEY");
    expect(body.textContent).not.toContain(KEYCHAIN_SHARED_SUFFIX_RULE);
    await submitForm(body);
    expect(saves.map((call) => call.name)).toEqual(["STRIPE_KEY"]);
  });

  test("the server's invalid_name reads as the rule the name actually breaks", () => {
    const refusal = { code: "invalid_name" as const, suggestedName: null };
    expect(keychainErrorMessage(refusal, "team", "STRIPE")).toBe(KEYCHAIN_SHARED_SUFFIX_RULE);
    expect(keychainErrorMessage(refusal, "user", "stripe")).toBe(KEYCHAIN_NAME_RULE);
    expect(keychainErrorMessage(refusal, "project")).toBe(KEYCHAIN_NAME_RULE);
  });

  test("LESSON_KEY passes the live check, and the server's LESSOPEN refusal reads as reserved", () => {
    expect(keychainNameMessage("LESSON_KEY", "project")).toBeNull();
    const refusal = { code: "reserved_name" as const, suggestedName: null };
    expect(keychainErrorMessage(refusal, "project", "LESSOPEN")).toBe(
      "That name is reserved by the system — choose another.",
    );
  });

  test("a GitHub token stays readable: the server refuses github.com as a hidden-key host", async () => {
    const { body } = await renderSheet();
    typeInto(inputByLabel(body, "Value"), "ghp_FAKEfake0000fake0000");
    expect(inputByLabel(body, "Name").value).toBe("GITHUB_TOKEN");
    expect(inputByLabel(body, "API host").value).toBe("");
    expect(radioByLabel(body, READABLE).getAttribute("data-state")).toBe("checked");
  });

  test("a deep link fills the name and focuses the value", async () => {
    // linkedom keeps no focus state, so record what the sheet focuses on open.
    const focused: Element[] = [];
    const focusSpy = spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
      focused.push(this);
    });
    const { body } = await renderSheet({ initialName: "STRIPE_KEY" });
    focusSpy.mockRestore();
    expect(inputByLabel(body, "Name").value).toBe("STRIPE_KEY");
    expect(focused).toContain(inputByLabel(body, "Value"));
    typeInto(inputByLabel(body, "Value"), FAKE_ANTHROPIC);
    // A name the agent asked for is never replaced by inference.
    expect(inputByLabel(body, "Name").value).toBe("STRIPE_KEY");
  });
});
