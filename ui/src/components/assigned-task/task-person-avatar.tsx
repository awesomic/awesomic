import { cva } from "class-variance-authority";
import type { ComponentProps, ReactElement } from "react";
import type { TaskPerson } from "@/api/types";
import { Avatar, AvatarFallback, AvatarImage, cn } from "@/components/ui";

/** "Daria Designer" → "DD"; one word keeps its first letter. */
export function personInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (
    words
      .slice(0, 2)
      .map((word) => word.charAt(0).toUpperCase())
      .join("") || "?"
  );
}

/**
 * A person's face wherever a task names them (task header, list rows, board cards): their photo,
 * else two-letter initials on the muted disc. `compact` fits the 20px sidebar slot.
 */
export function TaskPersonAvatar({
  person,
  size = "default",
  compact = false,
  className,
  ...props
}: {
  person: { name: string | null; avatarUrl: string | null };
  size?: "sm" | "default" | "lg";
  compact?: boolean;
  className?: string;
} & Omit<ComponentProps<typeof Avatar>, "children" | "size">): ReactElement {
  const name = person.name?.trim() || "Teammate";
  return (
    <Avatar size={size} title={name} {...props} className={cn(compact && "size-5", className)}>
      {person.avatarUrl ? <AvatarImage src={person.avatarUrl} alt="" /> : null}
      <AvatarFallback className={fallbackVariants({ compact })}>{personInitials(name)}</AvatarFallback>
    </Avatar>
  );
}

const fallbackVariants = cva("bg-muted font-medium text-muted-foreground", {
  variants: { compact: { true: "text-xs tracking-tighter", false: "text-xs" } },
});

/** The assignee in front, the creator behind; one face when both are the same person. */
export function AssignedTaskAvatars({
  assignee,
  creator,
  size = "default",
}: {
  assignee: TaskPerson | null;
  creator: TaskPerson | null;
  size?: "sm" | "default";
}): ReactElement {
  const people = [assignee, creator].filter(
    (person, index, all): person is TaskPerson =>
      person !== null && all.findIndex((other) => other?.id === person.id) === index,
  );
  return (
    // Side by side, not stacked: two initials discs that overlap clip each other's second letter.
    <div aria-hidden className="flex shrink-0 items-center gap-1">
      {people.map((person) => (
        <TaskPersonAvatar key={person.id} person={person} size={size} />
      ))}
    </div>
  );
}
