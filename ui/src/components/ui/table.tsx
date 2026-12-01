import type * as React from "react";

import { cn } from "../../lib/utils";

/**
 * `unwrapped` renders the bare `<table>`, without the scrolling container.
 *
 * The container carries `overflow-x: auto`, and CSS forbids pairing a
 * non-`visible` overflow on one axis with `visible` on the other: the browser
 * promotes the other axis to `auto` too. That makes the container a scroll
 * container on both axes, so a `sticky` header inside anchors to it instead of
 * to the real scrolling ancestor — and since the container never scrolls
 * vertically, the header slides away with the rows. The pairing cannot be undone
 * in CSS, so a caller that already owns a vertical scroll container and wants a
 * sticky header opts out of the wrapper entirely.
 */
function Table({ className, unwrapped = false, ...props }: React.ComponentProps<"table"> & { unwrapped?: boolean }) {
  const table = <table data-slot="table" className={cn("cn-table", className)} {...props} />;
  if (unwrapped) return table;
  return (
    <div data-slot="table-container" className="cn-table-container">
      {table}
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return <thead data-slot="table-header" className={cn("cn-table-header", className)} {...props} />;
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return <tbody data-slot="table-body" className={cn("cn-table-body", className)} {...props} />;
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return <tfoot data-slot="table-footer" className={cn("cn-table-footer", className)} {...props} />;
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr data-slot="table-row" className={cn("cn-table-row has-aria-expanded:bg-muted/50", className)} {...props} />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return <th data-slot="table-head" className={cn("cn-table-head", className)} {...props} />;
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return <td data-slot="table-cell" className={cn("cn-table-cell", className)} {...props} />;
}

function TableCaption({ className, ...props }: React.ComponentProps<"caption">) {
  return <caption data-slot="table-caption" className={cn("cn-table-caption", className)} {...props} />;
}

export { Table, TableBody, TableCaption, TableCell, TableFooter, TableHead, TableHeader, TableRow };
