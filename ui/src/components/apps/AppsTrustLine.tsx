import { ShieldCheck } from "lucide-react";

/** Once per page, under the title: who can use a connection and when. */
export function AppsTrustLine() {
  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground">
      <ShieldCheck aria-hidden className="mt-px size-4 shrink-0" />
      <span>Connections are private to you. Agents use them only in chats you start.</span>
    </p>
  );
}
