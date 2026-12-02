import { personLabel } from "@/lib/display-email";
import type { ChatParticipant } from "../../api/types";
import {
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarImage,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../ui";

export interface RailParticipant {
  id: string;
  name: string;
  avatarUrl: string;
}

function railInitials(value: string): string {
  const first = value.trim()[0];
  return first ? first.toUpperCase() : "?";
}

// Overlapping avatars of the OTHER people in a chat (the current user is never
// shown). Up to two faces, then a "+N" pill. Renders nothing for solo chats.
// Hovering the stack reveals a tooltip listing everyone in the chat by name.
export function RailAvatarStack({ participants }: { participants: RailParticipant[] }) {
  if (participants.length === 0) return null;
  const visible = participants.slice(0, 2);
  const overflow = participants.length - visible.length;
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <AvatarGroup className="-space-x-1">
              {visible.map((person) => (
                <Avatar key={person.id} size="sm" className="size-4! rounded-full">
                  <AvatarImage src={person.avatarUrl} alt={person.name} />
                  <AvatarFallback className="rounded-full text-[8px] leading-none">
                    {railInitials(person.name)}
                  </AvatarFallback>
                </Avatar>
              ))}
              {overflow > 0 && (
                <AvatarGroupCount className="size-4! rounded-full bg-muted text-[7px] font-medium leading-none text-muted-foreground">
                  +{overflow}
                </AvatarGroupCount>
              )}
            </AvatarGroup>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-56">
          <div className="flex flex-col gap-0.5">
            {participants.map((person) => (
              <span key={person.id} className="truncate">
                {person.name}
              </span>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// Map backend chat participants (avatar_url often null) onto the avatar-stack
// shape: name falls back to email, and a null avatar becomes "" so AvatarImage
// no-ops and AvatarFallback renders the initials.
export function toRailParticipants(participants: ChatParticipant[]): RailParticipant[] {
  return participants.map((person) => ({
    id: person.userId,
    name: personLabel(person, "Teammate"),
    avatarUrl: person.avatarUrl ?? "",
  }));
}
