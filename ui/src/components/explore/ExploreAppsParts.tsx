import type { ReactNode } from "react";
import { useState } from "react";
import { toast } from "sonner";
import { askForApp } from "@/api/apps";
import { ApiError } from "@/api/client";
import { Button, Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";

/** One Explore Apps section: a heading, an optional one-line subtitle, then its rows. */
export function AppsSection({
  id,
  title,
  subtitle,
  children,
}: {
  id: string;
  title: ReactNode;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="flex items-center gap-1.5 text-sm font-semibold">
        {title}
      </h3>
      {subtitle ? <p className="text-xs text-muted-foreground">{subtitle}</p> : null}
      <ul className="mt-2 grid grid-cols-1 gap-2 lg:grid-cols-2">{children}</ul>
    </section>
  );
}

/** A compact card for a bundle of sign-ins (Google Workspace) at the top of Apps. */
export function PresetCard({
  name,
  description,
  onConnect,
}: {
  name: string;
  description: string;
  onConnect: () => void;
}) {
  return (
    <Item variant="outline" size="sm" className="flex-nowrap bg-card">
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full">
          <span className="min-w-0 truncate">{name}</span>
        </ItemTitle>
        <ItemDescription className="line-clamp-1">{description}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={TABLET_TOUCH_BUTTON}
          onClick={onConnect}
          aria-label={`Connect ${name}`}
        >
          Connect
        </Button>
      </ItemActions>
    </Item>
  );
}

/** The server keeps only letters and digits of a request (`interestToolkit`); a query without any can't be asked for. */
const ASKABLE_QUERY = /[a-z0-9]/i;

/** "Can't find X? Ask us to add it": records the search as interest, once. */
export function AskForAppButton({ query }: { query: string }) {
  const [state, setState] = useState<"idle" | "sending" | "asked" | "limited">("idle");
  if (!ASKABLE_QUERY.test(query)) return null;
  const ask = async () => {
    setState("sending");
    try {
      await askForApp(query);
      setState("asked");
      toast(`Thanks — we'll look into adding ${query}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        setState("limited");
        return;
      }
      setState("idle");
      toast.error("Couldn't send your request. Try again.");
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      className="h-auto max-w-full whitespace-normal"
      disabled={state !== "idle"}
      onClick={() => void ask()}
    >
      {state === "asked"
        ? `Asked for ${query}`
        : state === "limited"
          ? "Too many requests — try again later"
          : `Can't find ${query}? Ask us to add it`}
    </Button>
  );
}
