import type { ReactElement, ReactNode } from "react";
import { cn, StyleScope } from "@/components/ui";

/**
 * Past the phone, the chat composer renders in Maia (preset bbVKEbb), the same as the
 * Recents composer; the phone keeps Mira. Its menus and dialogs follow through the scope.
 * The wrapper is `contents`, so it adds no box: the footer still lays out the composer itself.
 */
export function ChatComposerStyleScope({ maia, children }: { maia: boolean; children: ReactNode }): ReactElement {
  return (
    <StyleScope style={maia ? "maia" : "mira"}>
      <div className={cn("contents", maia && "style-maia")}>{children}</div>
    </StyleScope>
  );
}
