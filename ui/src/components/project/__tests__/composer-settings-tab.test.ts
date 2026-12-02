import { expect, test } from "bun:test";
import { availableSettingsTab } from "../new-chat-mobile/composer-settings-tab";

const chatTabs = (locked: boolean) => [
  { value: "model" as const, disabled: locked },
  { value: "effort" as const, disabled: locked },
  { value: "context" as const },
];

test("keeps the requested tab while the card offers it", () => {
  expect(availableSettingsTab(chatTabs(false), "effort")).toBe("effort");
});

test("while the agent works, Model and Effort hold and the card shows Context", () => {
  expect(availableSettingsTab(chatTabs(true), "model")).toBe("context");
  expect(availableSettingsTab(chatTabs(true), "effort")).toBe("context");
});

test("a tab the mode no longer offers falls back to the first one, Project on the new-chat row", () => {
  const newChatHuman = [{ value: "project" as const }, { value: "expert" as const }];
  expect(availableSettingsTab(newChatHuman, "effort")).toBe("project");
});

test("with every tab held it keeps the request; the capsule is disabled then", () => {
  expect(availableSettingsTab([{ value: "model" as const, disabled: true }], "model")).toBe("model");
});
