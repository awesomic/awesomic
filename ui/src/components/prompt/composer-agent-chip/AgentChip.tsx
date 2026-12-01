import { ArrowRight, X } from "lucide-react";
import type { ReactElement } from "react";
import type { MentionCandidate } from "../../../api/chat-v1-types";
import { agentDisplayLabel } from "../../../lib/agent-display-label";
import type { AgentProvider } from "../../../lib/agent-models";
import { ChatProviderLogo } from "../../project/chat-status-marker";
import { Badge, Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui";
export type SelectedAgent = Extract<MentionCandidate, { kind: "agent" }>;
export type ChipEffort = "low" | "medium" | "high" | "xhigh";

export { agentDisplayLabel };

export function AgentLogo({ provider, className }: { provider: string; className?: string }): ReactElement {
  return (
    <ChatProviderLogo
      provider={provider as AgentProvider}
      running={false}
      unread={false}
      {...(className ? { className } : {})}
    />
  );
}
export function AgentChip({
  agent,
  effort,
  onEffortChange,
  onRemove,
}: {
  agent: SelectedAgent;
  effort: ChipEffort;
  onEffortChange: (value: ChipEffort) => void;
  onRemove: () => void;
}): ReactElement {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1" data-agent-chip>
      <Badge variant="secondary" className="max-w-full min-w-0">
        <ArrowRight className="size-3 shrink-0" />
        <AgentLogo provider={agent.provider} className="size-3.5" />
        <span className="truncate">{agentDisplayLabel(agent)} · runs, billed to you</span>
      </Badge>
      <Select value={effort} onValueChange={(value) => onEffortChange(value as ChipEffort)}>
        <SelectTrigger size="sm" aria-label="Agent effort">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(["low", "medium", "high", "xhigh"] as const).map((value) => (
            <SelectItem key={value} value={value}>
              {value}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove agent" onClick={onRemove}>
        <X />
      </Button>
    </div>
  );
}
