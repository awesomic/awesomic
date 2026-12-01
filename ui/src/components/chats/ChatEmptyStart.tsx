import { ListTodo } from "lucide-react";
import type { ReactElement } from "react";
import { ChatPersonAvatar } from "../project/generation-byline";
import { Button } from "../ui";

/** The first screen of a DM with no messages yet: who it is with, and a few ways to start. */
export function ChatEmptyStart({
  name,
  avatarUrl,
  jobTitle,
  onSayHi,
  onTrack,
}: {
  name: string;
  avatarUrl: string | null;
  jobTitle: string | null;
  onSayHi: () => void;
  /** Present when the chat can be tracked as a task. */
  onTrack?: (() => void) | undefined;
}): ReactElement {
  const firstName = name.split(/\s+/)[0] || name;
  return (
    <div className="flex flex-col items-center gap-2 px-4 pt-[12vh] text-center">
      <ChatPersonAvatar
        name={name}
        avatarUrl={avatarUrl}
        className="size-16! [&_[data-slot=avatar-fallback]]:text-2xl! [&_[data-slot=avatar-fallback]]:font-semibold"
      />
      <h2 className="mt-2 text-lg font-semibold">{name}</h2>
      {jobTitle ? <p className="-mt-1 text-sm text-muted-foreground">{jobTitle}</p> : null}
      <p className="text-sm text-muted-foreground">This is the start of your conversation with {firstName}.</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <Button variant="outline" size="sm" className="rounded-full" onClick={onSayHi}>
          <span aria-hidden="true">👋</span> Say hi
        </Button>
        {onTrack ? (
          <Button variant="outline" size="sm" className="rounded-full" onClick={onTrack}>
            <ListTodo /> Track as task
          </Button>
        ) : null}
      </div>
    </div>
  );
}
