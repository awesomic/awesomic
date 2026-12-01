import { Blocks, KeyRound } from "lucide-react";
import type { ComponentType, ReactElement } from "react";
import type { PersonalConnectionMark } from "../../api/agent-session";
import { GithubIcon } from "../icons";

const ICONS: Record<PersonalConnectionMark["kind"], ComponentType<{ className?: string }>> = {
  app: Blocks,
  agent_tool: Blocks,
  key: KeyRound,
  github: GithubIcon,
};

/** What a ringed step used when the row has no app logo of its own: an app, a key, or GitHub. */
export function PersonalConnectionIcon({ kind }: { kind: PersonalConnectionMark["kind"] }): ReactElement {
  const Icon = ICONS[kind];
  return (
    <span aria-hidden className="inline-flex size-4 items-center justify-center rounded-md bg-background">
      <Icon className="size-3 text-foreground" />
    </span>
  );
}
