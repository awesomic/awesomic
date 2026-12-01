import { Users } from "lucide-react";
import {
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarImage,
  Item,
  ItemActions,
  ItemContent,
  ItemMedia,
  ItemTitle,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MEDIA_CLASS, STAGE_CLASS, TEAMMATE_AVATARS } from "./new-task-onboarding-media";
import { TalentCard } from "./new-task-onboarding-talent-card";

export function TeamVisual({ stories = false }: { stories?: boolean }) {
  return (
    <div aria-hidden className={cn(MEDIA_CLASS, STAGE_CLASS, "gap-3")}>
      <TalentCard stories={stories} />
      <Item
        variant="muted"
        className="onb-rise shrink-0 border border-border/70 p-3"
        style={{ animationDelay: "200ms" }}
      >
        <ItemMedia variant="icon">
          <Users />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="font-normal text-muted-foreground">Assign to a teammate</ItemTitle>
        </ItemContent>
        <ItemActions>
          <AvatarGroup>
            {TEAMMATE_AVATARS.map((teammate, index) => (
              <Avatar
                key={teammate.src}
                size="sm"
                className="onb-pop"
                style={{ animationDelay: `${480 + index * 90}ms` }}
              >
                <AvatarImage src={teammate.src} alt="" />
                <AvatarFallback className="text-xs font-semibold">{teammate.initials}</AvatarFallback>
              </Avatar>
            ))}
            <AvatarGroupCount className="onb-pop text-xs font-semibold" style={{ animationDelay: "660ms" }}>
              +3
            </AvatarGroupCount>
          </AvatarGroup>
        </ItemActions>
      </Item>
    </div>
  );
}
