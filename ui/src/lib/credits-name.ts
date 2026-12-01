// Not in the open-source edition. Private source: same path.
// No credits in this edition: turns that no personal account runs use the model keys this Studio
// is configured with, on this Studio's own machine.
export const CREDITS_NAME = "Studio model keys";

export const HOSTING_COPY = {
  subscriptionTurnTooltip: (appName: string) =>
    `The official ${appName} application and its sub-agents ran on the account owner's plan. Tools and Agent Fusion helpers used this Studio's model keys.`,
  proxyTurnTooltip: (providerName: string) =>
    `${providerName} requests, sub-agents and Agent Fusion helpers included, went to the proxy the account owner configured. Tools, and helpers on a provider without a proxy, used this Studio's model keys.`,
  studioTurnTooltip: (providerName: string) =>
    `${providerName} model tokens, tools, and subagents use this Studio's model keys`,
  subscriptionAccountRuns:
    "Runs on this Studio using your subscription, sub-agents included. Tools and Agent Fusion helpers use this Studio's model keys.",
  proxyAccountRuns:
    "Runs on this Studio through your proxy, including sub-agents and Agent Fusion helpers on this provider. Tools, and helpers on a provider you have no proxy for, use this Studio's model keys.",
  subscriptionsSectionCover: "Tools and Agent Fusion helpers still use this Studio's model keys.",
  subscriptionRiskDisclosure: [
    "You stay the account owner. Awesomic runs the official Claude Code or Codex app on this Studio's machine, and uses the connection only for turns you start and manage. It is never shared, pooled, resold, transferred, or used for collaborators, scheduled work, or another customer.",
    "Model usage from those turns, including Claude Code or Codex sub-agents, applies to your provider subscription. Tools and Agent Fusion helpers continue to use this Studio's model keys.",
    "Awesomic stores the connection encrypted. During a turn, the official app receives a task-private runtime copy. Awesomic saves encrypted session updates when needed.",
    "Software running on that computer with the same system access may be able to read the connection while a turn is running, so use it only with projects and software you trust.",
    "Disconnecting immediately prevents new turns and deletes the active encrypted connection. Awesomic attempts to stop an active turn.",
  ],
  subscriptionRiskConsent: "I agree to connect this account to this Studio.",
  studioTokensDescription: "Model usage on this Studio's model keys.",
  personalTokensDescription:
    "Model usage through a personal subscription or personal connection. It does not use this Studio's model keys.",
  subscriptionsLoading: "Loading your subscriptions",
  subscriptionsLoadFailed: "Your subscriptions couldn't load",
  connectChatPermission: "Allow starting chats",
  connectChatCost: "It uses this Studio's model keys.",
  connectKeyChatScope: "Each chat runs a Studio agent that can edit project files and uses this Studio's model keys.",
  savedEstimateLabel: "Estimated model-key spend saved · 30d",
  connectAgentsIntro:
    "Let tools like Claude, ChatGPT, Cursor or VS Code read your projects and start chats in Studio through its MCP API. Chats run on this Studio's model keys, and you can disconnect any time.",
  usageCostIntro: "Cost is the estimated model, media and app spend recorded for this Studio's runs.",
} as const;
