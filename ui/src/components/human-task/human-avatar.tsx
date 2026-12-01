import type { ReactElement } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui";
import { cn } from "@/components/ui/cn";

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

export function HumanAvatar({
  name,
  avatarUrl,
  size = "default",
  className,
}: {
  name: string;
  avatarUrl: string | null;
  /** `sm` is the 24 px chat author-row avatar, the same size as the Agent chat's. */
  size?: "sm" | "default";
  className?: string;
}): ReactElement {
  return (
    <Avatar size={size} className={cn(size === "default" && "size-7!", className)}>
      {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
      <AvatarFallback aria-label={name}>{initials(name)}</AvatarFallback>
    </Avatar>
  );
}
