import type { AgentProvider } from "@/api/agent-session";
import { ChatAgentMark } from "../project/chat-status-marker";
import { ChatPersonAvatar } from "../project/generation-byline";
import { Avatar, AvatarFallback, AvatarGroup, Badge } from "../ui";
import { cn } from "../ui/cn";

/** The mark never has more circles than this: faces, an agent's logo and the count together. */
const MOST_CIRCLES = 3;
const MOST_AGENT_LOGOS = 2;

/**
 * A group chat's mark: overlapping circles, never more than three. Up to three other members show as that
 * many faces; with more, two faces and a grey circle that says how many more there are ("+2"). A group an
 * agent works in puts the agent's logo first, in a ringed circle the size of a face, then the people in the
 * room that is left: Claude with two others is the logo and two faces, Claude with ten is the logo, one face
 * and "+9". `memberCount` includes the reader and `faces` never does. The mark is as wide as its circles; the
 * row keeps one gap between it and the name.
 */
export function GroupFaces({
  faces,
  memberCount,
  agents = [],
  className,
}: {
  faces: readonly { id: string; name: string; avatarUrl: string | null }[];
  memberCount: number;
  /** The providers of the agents working in the group, first used first. */
  agents?: readonly string[];
  className?: string;
}) {
  const others = Math.max(memberCount - 1, faces.length);
  const logos = agents.slice(0, MOST_AGENT_LOGOS);
  const room = MOST_CIRCLES - logos.length;
  const counted = others > room;
  const shown = faces.slice(0, counted ? room - 1 : others);
  const more = others - shown.length;
  return (
    <AvatarGroup aria-hidden className={cn("w-fit shrink-0 -space-x-1.5 *:data-[slot=avatar]:ring-sidebar", className)}>
      {logos.map((provider) => (
        <ChatAgentMark key={provider} provider={provider as AgentProvider} labelled={false} />
      ))}
      {shown.map((face) => (
        <ChatPersonAvatar key={face.id} name={face.name} avatarUrl={face.avatarUrl} className="size-5!" />
      ))}
      {counted ? (
        <Avatar size="sm" className="size-5! shrink-0 rounded-full">
          <AvatarFallback className="rounded-full bg-border!">
            {/* A solid fill, so a face behind the circle never shows through. The number is a small badge's number: the type size the sidebar's unread counts use. */}
            <Badge size="sm" variant="ghost" className="h-auto! bg-transparent! p-0! tabular-nums text-foreground/70!">
              {more > 9 ? "9+" : `+${more}`}
            </Badge>
          </AvatarFallback>
        </Avatar>
      ) : null}
    </AvatarGroup>
  );
}
