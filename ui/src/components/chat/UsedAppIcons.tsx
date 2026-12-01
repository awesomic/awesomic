import type { ReactElement } from "react";
import type { PersonalConnectionMark } from "../../api/agent-session";
import { useAppDirectoryRevision, useAppIdentities } from "../../hooks/use-app-identities";
import { joinNames } from "../../lib/apps-connect";
import { resolveApp, sharedUsedAppsByClosingMessage, type TurnUsedApps } from "../../lib/connected-app-tools";
import { cn } from "../../lib/utils";
import { selectEnvelopes, useChatSessionStore } from "../../stores/chat-session-store";
import { AppLogo } from "../apps/AppLogo";
import { PersonalConnectionRing, personalConnectionRingVariants } from "./PersonalConnectionRing";

/** More apps than this fold into "+N" — the stack is a glance, not a list. */
const USED_APP_ICONS_MAX = 3;
const NO_PERSONAL: ReadonlyMap<string, PersonalConnectionMark> = new Map();

/** Overlapping logos of the connected apps a turn used; nothing when it used none. */
export function UsedAppIcons({
  toolkits,
  personal = NO_PERSONAL,
  explainPersonal = false,
  decorative = false,
  className,
}: {
  toolkits: readonly string[];
  /** Apps the turn used through its author's own connection in a shared chat: their logos wear the green ring. */
  personal?: ReadonlyMap<string, PersonalConnectionMark>;
  /** Ringed logos explain themselves on hover and tap. Only where the stack is not inside another button. */
  explainPersonal?: boolean;
  /** Beside text that already names the apps: hidden from screen readers. */
  decorative?: boolean;
  className?: string;
}): ReactElement | null {
  useAppIdentities(toolkits);
  if (toolkits.length === 0) return null;
  const apps = toolkits.map((toolkit) => resolveApp(toolkit));
  const shown = apps.slice(0, USED_APP_ICONS_MAX);
  const more = apps.length - shown.length;
  return (
    <span
      {...(decorative
        ? { "aria-hidden": true }
        : {
            // Explaining rings are buttons, which an `img` would hide from screen readers.
            role: explainPersonal && personal.size > 0 ? "group" : "img",
            "aria-label": `Used ${joinNames(apps.map((app) => (personal.has(app.toolkit) ? `${app.name} (personal)` : app.name)))}`,
          })}
      data-used-apps={toolkits.join(",")}
      className={cn("inline-flex shrink-0 items-center", className)}
    >
      {shown.map((app, index) => {
        const mark = personal.get(app.toolkit);
        if (mark && explainPersonal) {
          return (
            <PersonalConnectionRing
              key={app.toolkit}
              mark={mark}
              appName={app.name}
              className={cn(index > 0 && "ml-0.5")}
            >
              <AppLogo name={app.name} logoUrl={app.logoUrl} size="xs" />
            </PersonalConnectionRing>
          );
        }
        return (
          <AppLogo
            key={app.toolkit}
            name={app.name}
            logoUrl={app.logoUrl}
            size="xs"
            className={cn(mark ? personalConnectionRingVariants() : "ring-2 ring-background", index > 0 && "-ml-1")}
          />
        );
      })}
      {more > 0 ? <span className="ml-1 text-xs text-muted-foreground">+{more}</span> : null}
    </span>
  );
}

/** Under the reply that closes a turn: which connected apps the agent used for it. */
function UsedAppsFooter({
  toolkits,
  personal,
}: {
  toolkits: readonly string[];
  personal: ReadonlyMap<string, PersonalConnectionMark>;
}): ReactElement | null {
  useAppIdentities(toolkits);
  if (toolkits.length === 0) return null;
  const names = joinNames(toolkits.map((toolkit) => resolveApp(toolkit).name));
  return (
    <div
      data-testid="used-apps-footer"
      className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <UsedAppIcons toolkits={toolkits} personal={personal} explainPersonal decorative={personal.size === 0} />
      <span className="min-w-0 truncate">Used {names}</span>
    </div>
  );
}

const NO_APPS: TurnUsedApps = { toolkits: [], personal: NO_PERSONAL };

/** The used-apps footer of one reply in the live chat; nothing unless it closed a turn that used an app. */
export function MessageUsedApps({ messageId }: { messageId: string }): ReactElement | null {
  const envelopes = useChatSessionStore(selectEnvelopes);
  useAppDirectoryRevision();
  const used = sharedUsedAppsByClosingMessage(envelopes).get(messageId) ?? NO_APPS;
  return <UsedAppsFooter toolkits={used.toolkits} personal={used.personal} />;
}
