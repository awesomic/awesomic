import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui";
import { cn } from "@/components/ui/cn";

export function initialsFor(value: string): string {
  const first = value.trim()[0];
  return first ? first.toUpperCase() : "?";
}

/** Who chatted: the person's photo, or their initial on the muted disc. */
export function ChatPersonAvatar({
  name,
  avatarUrl,
  className,
}: {
  name: string;
  avatarUrl?: string | null | undefined;
  className?: string | undefined;
}) {
  return (
    <Avatar size="sm" className={cn("!size-5 shrink-0 rounded-full", className)}>
      {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
      <AvatarFallback className="rounded-full text-xs">{initialsFor(name)}</AvatarFallback>
    </Avatar>
  );
}
