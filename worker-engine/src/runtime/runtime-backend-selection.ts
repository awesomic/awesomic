import { PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, type ProjectRuntimeTarget } from "@/projects/project-runtime-target.ts";
import type { ActiveProjectAttachment, RuntimeServerRow } from "./runtime-server-store.ts";
import type { RuntimeBackendKind, RuntimeServerStatus } from "./runtime-wire.ts";
import {
  isRunnerRuntimeProvider,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  RUNTIME_PROVIDER_DIGITALOCEAN,
} from "./runtime-wire.ts";

/** Statuses where the server is expected to come up on its own — waiting helps. */
const TRANSITIONAL_STATUSES: readonly RuntimeServerStatus[] = [
  "paid_awaiting_provision",
  "provisioning",
  "bootstrapping",
  "rebooting",
];

export interface RuntimeBackendSelectionInput {
  activeAttachment: ActiveProjectAttachment | null;
  useVercelSandbox: boolean;
  projectTarget: ProjectRuntimeTarget;
}

const RUNNER_UNAVAILABLE_REASONS = ["provisioning", "unreachable", "deleted", "none"] as const;
export type RunnerUnavailableReason = (typeof RUNNER_UNAVAILABLE_REASONS)[number];
export interface RunnerUnavailableSelection {
  kind: "runner-unavailable";
  reason: RunnerUnavailableReason;
}
export type RuntimeBackendSelection = RuntimeBackendKind | RunnerUnavailableSelection;

export const RUNTIME_RUNNER_UNREACHABLE_MESSAGE =
  "Your server's runner is unreachable, so this chat can't run on it right now. Open the server panel and try Reboot; if it stays unreachable after a reboot, contact support so we can restore the runner.";

export function runnerProviderForTarget(target: ProjectRuntimeTarget) {
  return target === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER ? RUNTIME_PROVIDER_CLOUD_RUNNER : RUNTIME_PROVIDER_DIGITALOCEAN;
}

export function selectRuntimeBackendKind(input: RuntimeBackendSelectionInput): RuntimeBackendSelection {
  const selectedRunnerProvider = runnerProviderForTarget(input.projectTarget);
  if (
    isRunnerRuntimeProvider(input.activeAttachment?.server.provider) &&
    input.activeAttachment.server.provider === selectedRunnerProvider &&
    input.activeAttachment.server.status === "active" &&
    input.activeAttachment.server.runner_url &&
    input.activeAttachment.server.health_status !== "unreachable"
  ) {
    return input.activeAttachment.server.provider;
  }
  if (input.projectTarget === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER) {
    const server = input.activeAttachment?.server;
    if (!server || server.provider !== RUNTIME_PROVIDER_CLOUD_RUNNER)
      return { kind: "runner-unavailable", reason: "none" };
    if (server.status === "deleted" || server.status === "provision_failed" || server.status === "deleting") {
      return { kind: "runner-unavailable", reason: "deleted" };
    }
    if (server.status === "active") {
      return { kind: "runner-unavailable", reason: "unreachable" };
    }
    if (TRANSITIONAL_STATUSES.includes(server.status)) {
      return { kind: "runner-unavailable", reason: "provisioning" };
    }
    if (server.status === "quoted" || server.status === "checkout_pending") {
      return { kind: "runner-unavailable", reason: "none" };
    }
    if (
      server.status === "paused" ||
      server.status === "payment_past_due" ||
      server.status === "suspended" ||
      server.status === "abuse_suspended"
    ) {
      return { kind: "runner-unavailable", reason: "unreachable" };
    }
    // An unknown or newly added non-usable status must fail closed. The closed
    // reason set has no generic state, so provisioning is the safest copy.
    return { kind: "runner-unavailable", reason: "provisioning" };
  }
  if (input.useVercelSandbox) return "vercel";
  return "host";
}

function runnerUnavailableReasonText(reason: RunnerUnavailableReason): string {
  switch (reason) {
    case "provisioning":
      return "it is still getting ready";
    case "unreachable":
      return "it cannot be reached";
    case "deleted":
      return "it was deleted";
    case "none":
      return "it has not been created";
  }
}

export function runnerUnavailableMessage(reason: RunnerUnavailableReason): string {
  const retry = reason === "provisioning" || reason === "unreachable" ? " Try again in a minute." : "";
  return `This project's computer is not available right now (${runnerUnavailableReasonText(reason)}).${retry}`;
}

export function describeUnusableDigitalOceanRuntime(server: RuntimeServerRow | null): string | null {
  if (!server || server.provider !== RUNTIME_PROVIDER_DIGITALOCEAN) return null;
  if (server.status === "quoted" || server.status === "checkout_pending") return null;
  if (server.status === "provision_failed" || server.status === "deleted") return null;
  if (server.status === "active" && server.health_status === "unreachable") {
    return RUNTIME_RUNNER_UNREACHABLE_MESSAGE;
  }
  if (server.status === "active" && server.runner_url) {
    return "DigitalOcean runtime is active but is not attached to this project yet.";
  }
  if (server.status === "active") {
    return "DigitalOcean runtime is active but the runner has not registered a URL yet.";
  }
  if (TRANSITIONAL_STATUSES.includes(server.status)) {
    return `Your server is still getting ready (${server.status}). This usually takes a few minutes — please try again shortly. If it stays like this for more than 15 minutes, contact support.`;
  }
  return `Your server is currently ${server.status}, so this chat can't run on it right now. Please try again in a bit, or contact support if you think this is an error.`;
}
