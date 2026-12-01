/**
 * Accessible names for a chat row's status markers. Kept apart from the icon
 * components so the sidebar rail and the mobile row read from one rule — and so
 * the rule itself is testable in a layer CI actually runs.
 *
 * A row has two slots: a leading one that may hold the agent icon, and a
 * trailing one that may hold the running spinner or the unread dot. Exactly
 * which slot carries the name depends on whether the provider is known yet, so
 * that decision belongs here rather than in JSX.
 */
export interface ChatMarkerLabels {
  /** Name for the leading slot; null when it renders nothing. */
  iconLabel: string | null;
  /** Name for the trailing status slot; null when the leading slot speaks. */
  statusLabel: string | null;
}

export function resolveChatMarkerLabels(input: {
  hasIcon: boolean;
  providerLabel: string;
  running: boolean;
  unread: boolean;
}): ChatMarkerLabels {
  const iconLabel = input.hasIcon
    ? input.running
      ? `${input.providerLabel} is working`
      : `${input.providerLabel} chat`
    : null;
  // A chat can run before its provider is known. The spinner is visible either
  // way, so when there is no icon to speak the trailing slot has to.
  const statusLabel = input.running ? (input.hasIcon ? null : "Working") : input.unread ? "Unread" : null;
  return { iconLabel, statusLabel };
}
