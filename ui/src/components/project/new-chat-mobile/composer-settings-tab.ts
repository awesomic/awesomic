/** One tab of the phone composer's settings card. */
export type SettingsTab = "project" | "model" | "effort" | "context" | "expert";

/**
 * The tab the settings card shows: the one asked for while the card offers it and does not hold it
 * (Model and Effort while the agent works), else the first tab it does offer. Opening the card commits
 * this choice, so a card opened on Context while the agent works stays there when the agent stops.
 */
export function availableSettingsTab(
  tabs: readonly { value: SettingsTab; disabled?: boolean }[],
  requested: SettingsTab,
): SettingsTab {
  const offered = tabs.filter((entry) => !entry.disabled);
  return offered.some((entry) => entry.value === requested) ? requested : (offered[0]?.value ?? requested);
}
