import { expect, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Project } from "@/api/projects";
import type { ContextWindowStats } from "@/lib/context-window-stats";
import { ComposerSettingsCard } from "../new-chat-mobile/composer-settings-card";

type CardProps = ComponentProps<typeof ComposerSettingsCard>;

const contextStats = {
  usedTokens: 1_200,
  maxTokens: 200_000,
  usedPercent: 0.6,
  usedLabel: "1.2k",
  maxLabel: "200.0k",
  percentLabel: "0.6%",
  omittedToolResultTokens: 0,
  omittedToolResultLabel: null,
  omittedToolResultCount: 0,
  latestUsage: null,
  pricingThreshold: null,
  segments: [],
  tone: "neutral",
} as unknown as ContextWindowStats;

/** The props a chat passes: no project to pick and no Agent/Human mode. */
function chatProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    talentMode: null,
    project: null,
    open: false,
    onOpenChange: () => {},
    disabled: false,
    editorRef: { current: null },
    model: "gpt-6.1-terra",
    favoriteModel: null,
    defaultImageModel: null,
    defaultVideoModel: null,
    modelGroups: [] as unknown as CardProps["modelGroups"],
    onModelChange: () => {},
    onFavoriteModelChange: () => {},
    onDefaultImageModelChange: () => {},
    onDefaultVideoModelChange: () => {},
    reasoningEffort: "medium",
    fixedReasoningEffort: undefined,
    onReasoningEffortChange: () => {},
    contextStats,
    ...overrides,
  };
}

/** Whether a rendered button tag carries the `disabled` attribute (its classes name `disabled:` variants too). */
const isDisabled = (tag: string) => /\sdisabled(?:=""|(?=[\s>]))/.test(tag);

/** The capsule button's opening tag, which carries its label, size and disabled state. */
function capsule(props: CardProps): string {
  const html = renderToStaticMarkup(<ComposerSettingsCard {...props} />);
  const tag = html.match(/<button[^>]*data-composer-settings-capsule[^>]*>/)?.[0];
  if (!tag) throw new Error("no settings capsule rendered");
  return tag;
}

test("in a chat the capsule names the model, with no project slot", () => {
  const tag = capsule(chatProps());
  expect(tag).toContain('aria-label="Settings: GPT-6.1 Terra"');
  expect(tag).toContain("w-28");
  expect(isDisabled(tag)).toBe(false);
});

test("while the agent works the capsule stays open for Context and Compact", () => {
  expect(isDisabled(capsule(chatProps({ agentSettingsLocked: true })))).toBe(false);
});

test("with Model and Effort held and no Context to show, the capsule is disabled", () => {
  expect(isDisabled(capsule(chatProps({ agentSettingsLocked: true, contextStats: null })))).toBe(true);
});

test("on the new-chat row the capsule still leads with the project", () => {
  const project = {
    projects: [],
    selected: { id: "p1", name: "Launch" } as Project,
    lockReason: null,
    createDisabled: false,
    onChange: () => {},
  };
  const tag = capsule(chatProps({ project }));
  expect(tag).toContain('aria-label="Settings: Launch, GPT-6.1 Terra"');
  expect(tag).toContain("w-38");
});
