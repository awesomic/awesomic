import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MemberSpendLimit, TeamGroup, TeamMember } from "@/api/teams";
import type { TeamModelAllowlist } from "@/lib/team-model-allowlist";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

// Radix Select opens in a portal on pointer events linkedom does not have; a native
// select carries the same value/onValueChange contract, so the form's logic is what runs.
const ui = { ...(await import("@/components/ui")) };
type SelectStandInProps = {
  value?: string;
  onValueChange?(value: string): void;
  disabled?: boolean;
  children?: ReactNode;
};
mock.module("@/components/ui", () => ({
  ...ui,
  Select: ({ value, onValueChange, disabled, children }: SelectStandInProps) => (
    <select value={value} disabled={disabled} onChange={(e) => onValueChange?.(e.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

const { TeamMemberForm } = await import("../TeamMemberDialog");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MEMBER_ID = "00000000-0000-0000-0000-000000000003";

let root: Root | null = null;
let container: HTMLElement;
let failLimitWith: { status: number; message: string } | null = null;
// What the server reports as the member's limit after a group move.
let limitAfterMoveUsd: number | null = 30;
const sent: Record<string, unknown>[] = [];
let saved: TeamMember | null = null;
let closed = 0;
let removed = 0;

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(String(input)).toEndWith(`/teams/members/${MEMBER_ID}`);
  expect(init?.method).toBe("PATCH");
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  sent.push(body);
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  if ("role" in body) return json({ message: "Role updated", role: body.role });
  // A member with no limit takes the group's starting budget (Candidates: $30) on the move.
  if ("group_id" in body)
    return json({ group_id: body.group_id, hidden_default_project_chats: 2, spend_limit_usd: limitAfterMoveUsd });
  if (failLimitWith) return json({ message: failLimitWith.message }, failLimitWith.status);
  const limit = body.spend_limit_usd as number | null;
  return json({ spend_limit: limit === null ? null : { limit_usd: limit, spent_usd: 0, remaining_usd: limit } });
}) as unknown as typeof fetch;

function memberWith(spendLimit: MemberSpendLimit | null | undefined, role = "member"): TeamMember {
  return { id: MEMBER_ID, name: "Maya Marketer", email: "marketer@somic.local", role, spendLimit } as TeamMember;
}

/** Owns the member the way the team page does, so a save re-renders with the server's answer. */
function Harness({
  initial,
  roleOptions,
  teamAllowlist,
  groups,
}: {
  initial: TeamMember;
  roleOptions: string[];
  teamAllowlist?: TeamModelAllowlist | undefined;
  groups?: TeamGroup[] | undefined;
}) {
  const [member, setMember] = useState(initial);
  return (
    <TeamMemberForm
      member={member}
      roleOptions={roleOptions}
      teamAllowlist={teamAllowlist}
      groups={groups}
      onSaved={(next) => {
        saved = next;
        setMember(next);
      }}
      onClose={() => closed++}
      onRemove={() => removed++}
    />
  );
}

async function render(
  initial: TeamMember,
  roleOptions = ["member", "owner"],
  teamAllowlist?: TeamModelAllowlist,
  groups?: TeamGroup[],
) {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  // The form's title and description are Radix dialog parts and need their Dialog root.
  const { Dialog } = await import("@/components/ui");
  await act(async () =>
    root?.render(
      <Dialog open>
        <Harness initial={initial} roleOptions={roleOptions} teamAllowlist={teamAllowlist} groups={groups} />
      </Dialog>,
    ),
  );
}

/** `request()` awaits fetch and then `response.json()`, so a single microtask tick is not enough. */
async function settle() {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`missing button "${label}"`);
  return found;
}

async function click(label: string) {
  await act(async () => button(label).click());
  await settle();
}

function limitInput(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[aria-label="Spending limit in USD"]');
}

/** Sets a field's value past React's value tracker, so the change is seen as one. */
function setNativeValue(el: Element, value: string) {
  let proto = Object.getPrototypeOf(el);
  while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
}

async function typeAmount(value: string) {
  const input = limitInput();
  if (!input) throw new Error("missing amount input");
  // linkedom's document has no `oninput`, so React falls back to its old value-change
  // polyfill: it watches the focused field through `attachEvent` and reads a change on
  // keyup. Give the field no-op hooks and type the way that polyfill listens.
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  await act(async () => {
    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    setNativeValue(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("keyup", { bubbles: true }));
  });
}

async function pickRole(role: string) {
  await pickOption(role);
}

async function pickOption(value: string) {
  const select = [...container.querySelectorAll<HTMLSelectElement>("select")].find((candidate) =>
    [...candidate.querySelectorAll("option")].some((option) => option.getAttribute("value") === value),
  );
  if (!select) throw new Error(`missing select with "${value}"`);
  // linkedom's select has no value setter; it reads the value from the selected option.
  await act(async () => {
    for (const option of select.querySelectorAll("option")) {
      if (option.getAttribute("value") === value) option.setAttribute("selected", "");
      else option.removeAttribute("selected");
    }
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  failLimitWith = null;
  limitAfterMoveUsd = 30;
  sent.length = 0;
  saved = null;
  closed = 0;
  removed = 0;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("TeamMemberForm", () => {
  test("Save is off until something changes", async () => {
    await render(memberWith({ limitUsd: 30, spentUsd: 10, remainingUsd: 20 }));

    expect(button("Save changes").disabled).toBe(true);
    expect(limitInput()?.value).toBe("30");
    expect(container.textContent).toContain("$20.00 left of $30.00 limit");
  });

  test("sets a limit and closes the card", async () => {
    await render(memberWith(null));
    await typeAmount("25");
    await click("Save changes");

    expect(sent).toEqual([{ spend_limit_usd: 25 }]);
    expect(saved?.spendLimit).toEqual({ limitUsd: 25, spentUsd: 0, remainingUsd: 25 });
    expect(closed).toBe(1);
  });

  test("an emptied field removes the limit", async () => {
    await render(memberWith({ limitUsd: 30, spentUsd: 10, remainingUsd: 20 }));
    await typeAmount("");
    await click("Save changes");

    expect(sent).toEqual([{ spend_limit_usd: null }]);
    expect(saved?.spendLimit).toBeNull();
  });

  test("refuses an amount that is not one, without asking the server", async () => {
    await render(memberWith(null));
    await typeAmount("-5");
    await click("Save changes");

    expect(container.textContent).toContain("Enter an amount in USD, or leave it empty for no limit.");
    expect(sent).toEqual([]);
    expect(closed).toBe(0);
  });

  test("making someone an owner sends only the role and hides the limit", async () => {
    await render(memberWith({ limitUsd: 30, spentUsd: 10, remainingUsd: 20 }));
    await pickRole("owner");

    expect(limitInput()).toBeNull();
    await click("Save changes");

    expect(sent).toEqual([{ role: "owner" }]);
    expect(saved?.role).toBe("owner");
    expect(saved?.spendLimit).toBeNull();
  });

  test("making someone an owner clears their model list, as the server does", async () => {
    await render({
      ...memberWith({ limitUsd: 30, spentUsd: 10, remainingUsd: 20 }),
      allowedAgentModels: ["gpt-6.1-sol"],
    });
    await pickRole("owner");
    await click("Save changes");

    expect(sent).toEqual([{ role: "owner" }]);
    expect(saved?.allowedAgentModels).toBeNull();
  });

  test("a demoted owner gets the role first, then the limit", async () => {
    await render(memberWith(null, "owner"));
    await pickRole("member");
    await typeAmount("15");
    await click("Save changes");

    expect(sent).toEqual([{ role: "member" }, { spend_limit_usd: 15 }]);
    expect(saved?.role).toBe("member");
    expect(saved?.spendLimit?.limitUsd).toBe(15);
  });

  test("keeps the card open on the server's refusal, with the role that did save", async () => {
    failLimitWith = { status: 403, message: "Only the team owner can set a spending limit" };
    await render(memberWith(null, "owner"));
    await pickRole("member");
    await typeAmount("40");
    await click("Save changes");

    expect(container.textContent).toContain("Only the team owner can set a spending limit");
    expect(saved?.role).toBe("member");
    expect(closed).toBe(0);
    expect(limitInput()?.value).toBe("40");
  });

  test("a viewer with one role to give sees the role in a disabled picker", async () => {
    await render(memberWith(null), ["member"]);

    expect(container.querySelector("select")?.hasAttribute("disabled")).toBe(true);
    expect(container.textContent).toContain("Only the team owner can change roles.");
  });

  test("an owner viewer gets an enabled picker", async () => {
    await render(memberWith(null));

    expect(container.querySelector("select")?.hasAttribute("disabled")).toBe(false);
    expect(container.textContent).not.toContain("Only the team owner can change roles.");
  });

  test("a spent-down limit reads as used up, in the destructive colour", async () => {
    await render(memberWith({ limitUsd: 30, spentUsd: 34.29, remainingUsd: -4.29 }));

    const summary = [...container.querySelectorAll("p")].find((p) => p.textContent?.startsWith("Limit used up"));
    expect(summary?.textContent).toBe("Limit used up: $34.29 of $30.00");
    expect(summary?.className).toContain("text-destructive");
  });

  test("shows how many of the team's models this member may run, as the way into their models", async () => {
    await render(
      { ...memberWith(null), allowedAgentModels: ["claude-sonnet-5-5"] },
      ["member", "owner"],
      ["claude-sonnet-5-5", "claude-haiku-5-5"],
    );

    const models = container.querySelector<HTMLButtonElement>('button[aria-label="Models for Maya Marketer"]');
    expect(models?.textContent).toBe("1 of 2");
    expect(models?.disabled).toBe(false);
    expect(sent).toEqual([]);
  });

  test("no Models field when the server withholds the member's list", async () => {
    await render(memberWith(null));

    expect(container.querySelector('button[aria-label="Models for Maya Marketer"]')).toBeNull();
  });

  test("an owner's models are the team's: no Models field for an owner, or once owner is picked", async () => {
    await render({ ...memberWith(null, "owner"), allowedAgentModels: null });
    expect(container.querySelector('button[aria-label="Models for Maya Marketer"]')).toBeNull();

    await render({ ...memberWith(null), allowedAgentModels: ["claude-sonnet-5-5"] });
    expect(container.querySelector('button[aria-label="Models for Maya Marketer"]')).not.toBeNull();
    await pickRole("owner");
    expect(container.querySelector('button[aria-label="Models for Maya Marketer"]')).toBeNull();
  });

  test("Remove from team hands off to the page's confirmation", async () => {
    await render(memberWith(null));
    await click("Remove from team");

    expect(removed).toBe(1);
    expect(sent).toEqual([]);
  });

  describe("group", () => {
    const CANDIDATES: TeamGroup = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Candidates",
      viewerScope: "own",
      joinCode: null,
      newMemberBudgetUsd: 30,
      codexRoute: "standard",
      memberCount: 0,
    };
    const INTERNAL: TeamGroup = {
      ...CANDIDATES,
      id: "22222222-2222-4222-8222-222222222222",
      name: "Internal",
      viewerScope: "all",
    };
    const grouped = (spendLimit: MemberSpendLimit | null = null) =>
      ({ ...memberWith(spendLimit), groupId: null }) as TeamMember;

    test("moving a member into a group that sees only their own work warns first and saves the group alone", async () => {
      await render(grouped(), ["member", "owner"], undefined, [CANDIDATES, INTERNAL]);
      expect(container.textContent).toContain("Sees the team's shared work");
      await pickOption(CANDIDATES.id);
      expect(container.textContent).toContain("They will stop seeing teammates' work");
      expect(container.textContent).toContain("starting budget of $30.00");
      await click("Save changes");
      expect(sent).toEqual([{ group_id: CANDIDATES.id }]);
      expect(saved?.groupId).toBe(CANDIDATES.id);
      // The card shows the starting budget the move gave them, without a reload.
      expect(saved?.spendLimit).toEqual({ limitUsd: 30, spentUsd: 0, remainingUsd: 30 });
      expect(closed).toBe(1);
    });

    test("a member who already has a limit keeps it, spending included, after the move", async () => {
      const existing = { limitUsd: 50, spentUsd: 20, remainingUsd: 30 };
      limitAfterMoveUsd = 50;
      await render(grouped(existing), ["member", "owner"], undefined, [CANDIDATES, INTERNAL]);
      await pickOption(CANDIDATES.id);
      expect(container.textContent).not.toContain("starting budget");
      await click("Save changes");
      expect(sent).toEqual([{ group_id: CANDIDATES.id }]);
      expect(saved?.groupId).toBe(CANDIDATES.id);
      expect(saved?.spendLimit).toEqual(existing);
    });

    test("a group that sees everything gives no warning", async () => {
      await render(grouped({ limitUsd: 5, spentUsd: 0, remainingUsd: 5 }), ["member", "owner"], undefined, [
        CANDIDATES,
        INTERNAL,
      ]);
      await pickOption(INTERNAL.id);
      expect(container.textContent).not.toContain("They will stop seeing");
      expect(container.textContent).not.toContain("starting budget");
    });

    test("the picker is not offered for an owner, nor without groups", async () => {
      await render({ ...grouped(), role: "owner" } as TeamMember, ["member", "owner"], undefined, [CANDIDATES]);
      expect(container.textContent).not.toContain("No group");
      act(() => root?.unmount());
      root = null;
      await render(grouped(), ["member", "owner"], undefined, []);
      expect(container.textContent).not.toContain("No group");
    });
  });
});
