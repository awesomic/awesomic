import type { AgentEventEnvelope, PersonalConnectionMark } from "../api/agent-session";

/** The mark on a tool_use envelope, when the call used the turn author's own credential in a shared chat. */
export function personalConnectionOf(
  payload: AgentEventEnvelope["content"] | undefined,
): PersonalConnectionMark | null {
  return payload?.type === "tool_use" ? (payload.personalConnection ?? null) : null;
}

/** The mark of a grouped activity step: the first of its calls that used a personal credential. */
export function personalConnectionOfEntry(envelopes: readonly AgentEventEnvelope[]): PersonalConnectionMark | null {
  for (const envelope of envelopes) {
    const mark = personalConnectionOf(envelope.content);
    if (mark) return mark;
  }
  return null;
}

/**
 * The mark a collapsed turn row shows beside its app logos: a key or GitHub use
 * always (no logo shows it), an app use only when no ringed logo is on screen.
 */
export function collapsedPersonalMark(
  envelopes: readonly AgentEventEnvelope[],
  ringedLogoShown: boolean,
): PersonalConnectionMark | null {
  let appMark: PersonalConnectionMark | null = null;
  for (const envelope of envelopes) {
    const mark = personalConnectionOf(envelope.content);
    if (!mark) continue;
    if (mark.kind === "key" || mark.kind === "github") return mark;
    appMark ??= mark;
  }
  return ringedLogoShown ? null : appMark;
}

function owner(mark: PersonalConnectionMark): string {
  return mark.ownerName ? `${mark.ownerName}'s` : "the sender's";
}

/** One short line for the tooltip: what is personal and whose it is. */
export function personalConnectionLabel(mark: PersonalConnectionMark, appName?: string | null): string {
  switch (mark.kind) {
    case "app":
    case "agent_tool":
      return `Personal app — ${appName || "This app"} is using ${owner(mark)} own connection in a shared project.`;
    case "key":
      return `Personal key — this step runs with ${owner(mark)} own keys in a shared project.`;
    case "github":
      return `Personal GitHub — this step runs with ${owner(mark)} own GitHub token in a shared project.`;
  }
}
