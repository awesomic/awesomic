import { type ReactElement, useEffect, useRef } from "react";
import { cn } from "@/components/ui/cn";
import type { MentionCandidate } from "../../../api/chat-v1-types";
import { ChatPersonAvatar } from "../../project/generation-byline";
import { Item, ItemContent, ItemMedia, ItemTitle } from "../../ui";
import { AgentLogo, agentDisplayLabel } from "./AgentChip";
export function candidateKey(candidate: MentionCandidate): string {
  return candidate.kind === "person" ? `person:${candidate.id}` : `agent:${candidate.provider}:${candidate.model}`;
}
export function candidateDisabledReason(candidate: MentionCandidate, projectName: string): string | null {
  if (candidate.kind === "person" || candidate.allowed) return null;
  return candidate.reason === "VIEW_ONLY" ? `You need edit access in ${projectName}` : "Not allowed by team";
}
export function orderedMentionCandidates(candidates: readonly MentionCandidate[]): MentionCandidate[] {
  return [...candidates.filter((c) => c.kind === "person"), ...candidates.filter((c) => c.kind === "agent")];
}
export function ChatMentionMenu({
  listboxId,
  candidates,
  active,
  onSelect,
  projectName,
  dm = false,
}: {
  listboxId: string;
  candidates: readonly MentionCandidate[];
  active: number;
  onSelect: (candidate: MentionCandidate) => void;
  projectName: string;
  dm?: boolean;
}): ReactElement {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[id="${listboxId}-option-${active}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active, listboxId, candidates]);
  return (
    <div
      role="listbox"
      ref={list}
      id={listboxId}
      aria-label="Mentions"
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
    >
      {(["person", "agent"] as const)
        .filter((kind) => (!dm || kind === "person") && candidates.some((c) => c.kind === kind))
        .map((kind) => (
          <div key={kind}>
            <div className="px-2 py-1 text-xs text-muted-foreground">{kind === "person" ? "Human" : "Agents"}</div>
            {candidates.map((candidate, index) =>
              candidate.kind !== kind ? null : (
                <Item
                  key={candidateKey(candidate)}
                  id={`${listboxId}-option-${index}`}
                  aria-describedby={
                    candidateDisabledReason(candidate, projectName) ? `${listboxId}-reason-${index}` : undefined
                  }
                  role="option"
                  aria-selected={active === index}
                  aria-disabled={candidateDisabledReason(candidate, projectName) !== null}
                  size="xs"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    if (!candidateDisabledReason(candidate, projectName)) onSelect(candidate);
                  }}
                  className={cn("phone:min-h-11", active === index && "bg-muted")}
                >
                  <ItemMedia>
                    {candidate.kind === "person" ? (
                      <ChatPersonAvatar name={candidate.name} avatarUrl={candidate.avatarUrl} className="size-5" />
                    ) : (
                      <AgentLogo provider={candidate.provider} />
                    )}
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{candidate.kind === "person" ? candidate.name : agentDisplayLabel(candidate)}</ItemTitle>
                    {candidateDisabledReason(candidate, projectName) ? (
                      <span id={`${listboxId}-reason-${index}`} className="text-xs text-muted-foreground">
                        {candidateDisabledReason(candidate, projectName)}
                      </span>
                    ) : null}
                  </ItemContent>
                </Item>
              ),
            )}
          </div>
        ))}
    </div>
  );
}
