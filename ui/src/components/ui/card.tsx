import type * as React from "react";

import { cn } from "../../lib/utils";

function Card({
  className,
  size = "default",
  padding = "default",
  ...props
}: React.ComponentProps<"div"> & {
  size?: "default" | "sm";
  /**
   * `none` strips Mira's default `cn-card` py/gap so consumers can flush
   * child content (image hero, table) to card edges without `!important`
   * overrides on the inline className.
   */
  padding?: "default" | "none";
}) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={cn(
        "cn-card group/card flex flex-col",
        // `!` overrides cn-card's @apply py-4/gap-4 + data-[size=sm]:py-3/gap-3
        // which land later in the stylesheet cascade. Encapsulated here so
        // consumers don't sprinkle `!important` at call-sites.
        padding === "none" && "!py-0 !gap-0",
        className,
      )}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        "cn-card-header group/card-header @container/card-header grid auto-rows-min items-start has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto]",
        className,
      )}
      {...props}
    />
  );
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-title" className={cn("cn-card-title cn-font-heading", className)} {...props} />;
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-description" className={cn("cn-card-description", className)} {...props} />;
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn("cn-card-action col-start-2 row-span-2 row-start-1 self-start justify-self-end", className)}
      {...props}
    />
  );
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-content" className={cn("cn-card-content", className)} {...props} />;
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-footer" className={cn("cn-card-footer flex items-center", className)} {...props} />;
}

export { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle };
