import type { ConnectionStatus } from "./app-wire.ts";

/**
 * What an agent tells a person whose app it cannot use, by the app's real
 * state: resume a paused app, reconnect an expired sign-in, connect a missing
 * one — each on that app's own page, which offers exactly that button (and
 * Remove). One wording for the turn note and every tool refusal, so the agent
 * leads with the step the app needs instead of improvising "disconnect and reconnect".
 */

/** How an agent sees one of the person's sign-ins. */
export type AgentAppStatus = "connected" | "paused" | "needs_reconnect";

/**
 * Only `active` and `expired` sign-ins have a state the app's page acts on
 * (Resume / Reconnect); every other status — and any new one — is null: the
 * page offers Add, so the step is to connect it.
 */
export function agentAppStatus(row: { status: ConnectionStatus; enabled: boolean }): AgentAppStatus | null {
  switch (row.status) {
    case "active":
      return row.enabled ? "connected" : "paused";
    case "expired":
      return "needs_reconnect";
    default:
      return null;
  }
}

/** `{appsPageUrl}/{toolkit}` opens that app's page in Explore. */
function appPageUrl(appsPageUrl: string, toolkit: string): string {
  return `${appsPageUrl.replace(/\/+$/, "")}/${encodeURIComponent(toolkit)}`;
}

/** One sentence naming the step; `status: null` = the person has no sign-in for this app. */
export function appNextStep(
  app: { name: string; toolkit: string; status: Exclude<AgentAppStatus, "connected"> | null },
  appsPageUrl: string,
): string {
  const url = appPageUrl(appsPageUrl, app.toolkit);
  switch (app.status) {
    case "paused":
      return `${app.name} is paused: the user can resume it at ${url}`;
    case "needs_reconnect":
      return `The ${app.name} sign-in expired: the user can reconnect it at ${url}`;
    case null:
      return `The user has not connected ${app.name}: they can connect it at ${url}`;
  }
}

/** The turn line for the author's paused or expired apps; empty when there are none. */
export function formatStoppedAppsNote(
  apps: readonly { name: string; toolkit: string; status: "paused" | "needs_reconnect" }[],
  appsPageUrl: string,
): string {
  if (apps.length === 0) return "";
  return [
    `Apps the user connected that agents cannot use right now: ${apps.map((app) => appNextStep(app, appsPageUrl)).join("; ")}.`,
    "If the user asks for one of these, lead with that exact step; only if it does not work, they can Remove the app on the same page and connect it again.",
  ].join("\n");
}
