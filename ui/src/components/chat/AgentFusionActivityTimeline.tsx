import { type ReactElement, useState } from "react";
import claudeCodeLogo from "@/assets/provider-logos/claude-code.svg";
import codexLogo from "@/assets/provider-logos/codex.svg";
import type { AgentEventEnvelope } from "../../api/agent-session";
import type { AgentFusionParticipant, AgentFusionProvider } from "../../lib/agent-fusion-ui";
import { displayPaths } from "../../lib/display-paths";
import { ChevronDownIcon, ChevronRightIcon } from "../icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";

interface AgentFusionActivityTimelineProps {
  participants: readonly AgentFusionParticipant[];
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null;
}

const PROVIDER_LOGOS = {
  claude: claudeCodeLogo,
  codex: codexLogo,
} as const satisfies Record<AgentFusionProvider, string>;

const STATUS_LABELS = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<AgentFusionParticipant["status"], string>;

const STATUS_TONES = {
  running: "text-running",
  completed: "text-success",
  failed: "text-error",
  stopped: "text-muted-foreground",
} as const satisfies Record<AgentFusionParticipant["status"], string>;

const MODE_LABELS = {
  read_only: "Read only",
  workspace_write: "Workspace write",
} as const satisfies Record<AgentFusionParticipant["mode"], string>;

export function AgentFusionActivityTimeline({
  participants,
  renderEnvelope,
}: AgentFusionActivityTimelineProps): ReactElement {
  return (
    <div className="border-l border-border pl-3" data-testid="agent-fusion-timeline">
      <div className="space-y-2">
        {participants.map((participant) => (
          <AgentFusionActivityLine key={participant.key} participant={participant} renderEnvelope={renderEnvelope} />
        ))}
      </div>
    </div>
  );
}

function AgentFusionActivityLine({
  participant,
  renderEnvelope,
}: {
  participant: AgentFusionParticipant;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null;
}): ReactElement {
  const [open, setOpen] = useState(participant.status === "running");
  const ChevronIcon = open ? ChevronDownIcon : ChevronRightIcon;
  const logo = PROVIDER_LOGOS[participant.provider];
  const statusTone = STATUS_TONES[participant.status];

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="relative">
      <CollapsibleTrigger className="flex w-full items-start gap-2 rounded-md px-2 py-2 text-left transition-colors hover:bg-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background">
          <img src={logo} alt="" className="size-full p-1 object-contain" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">{participant.label}</span>
            <span className="text-text-muted">Model: {participant.modelLabel}</span>
            {participant.executionProvider === "cursor" ? <span className="text-text-muted">via Cursor</span> : null}
            <span className={["text-studio-chat-meta font-medium", statusTone].join(" ")}>
              {STATUS_LABELS[participant.status]}
            </span>
          </span>
          <span className="mt-0.5 block truncate text-studio-chat-meta text-muted-foreground">
            {MODE_LABELS[participant.mode]} · {participant.summary}
          </span>
          {participant.finalAnswer ? (
            <span className="mt-1 line-clamp-2 block text-studio-chat-ui text-muted-foreground">
              {displayPaths(participant.finalAnswer)}
            </span>
          ) : null}
        </span>
        <ChevronIcon className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-9 mt-2 space-y-3">{open ? participant.envelopes.map(renderEnvelope) : null}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
