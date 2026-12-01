import type { ReactNode } from "react";
import { MarketingShell } from "@/components/marketing/MarketingShell";

interface AuthSceneProps {
  heading: string;
  /** One line under the heading; may emphasize a value inline, such as the address an email went to. */
  description: ReactNode;
  /** A symbol above the heading, for a screen that is one message rather than a form. */
  icon?: ReactNode;
  children: ReactNode;
  /** Small text under the card, outside it. */
  belowCard?: ReactNode;
}

/**
 * The signed-out frame shared by every auth screen (sign in, sign up, password
 * reset, email verification): the new-task landscape still, the app mark, and a
 * frosted card with one heading and one line of description.
 */
export function AuthScene({ heading, description, icon, children, belowCard }: AuthSceneProps) {
  return (
    <MarketingShell
      nav={false}
      footer={false}
      bgClassName="bg-background"
      mainClassName="relative isolate flex min-h-full items-center justify-center overflow-hidden bg-background pl-[max(1rem,var(--app-inset-left))] pt-[max(1.5rem,var(--app-inset-top))] pr-[max(1rem,var(--app-inset-right))] pb-[max(1.5rem,var(--app-inset-bottom))]"
    >
      {/* The same still the new-task page opens on, so signing in feels like stepping into it. */}
      <img
        src="/new-task-bg.jpg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 size-full object-cover"
      />
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3">
          <div className="size-14 overflow-hidden rounded-2xl bg-white shadow-lg ring-1 ring-foreground/5">
            <img src="/apple-touch-icon.png" alt="" className="size-full" />
          </div>
          <img src="/awesomic-logo.svg" alt="Awesomic" className="h-4 w-auto dark:invert" />
        </div>
        <div className="rounded-3xl bg-background/80 p-6 shadow-2xl ring-1 ring-foreground/8 backdrop-blur-xl sm:p-8">
          <div className="mb-6 text-center">
            {icon ? <div className="mb-4 flex justify-center">{icon}</div> : null}
            <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">{heading}</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">{description}</p>
          </div>
          {children}
        </div>
        {belowCard ? (
          <div className="mt-4 text-center text-xs font-medium text-white drop-shadow-md">{belowCard}</div>
        ) : null}
      </div>
    </MarketingShell>
  );
}
