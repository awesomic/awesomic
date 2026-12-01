import type { ReactNode } from "react";
import { Card } from "@/components/ui";

export interface TrustFact {
  label: string;
  value: ReactNode;
}

export function TrustColumn({ facts, footer }: { facts: readonly TrustFact[]; footer?: ReactNode }) {
  return (
    <Card className="gap-0 overflow-hidden p-0">
      <dl className="divide-y divide-border">
        {facts.map((fact) => (
          <div key={fact.label} className="grid gap-1 px-4 py-3">
            <dt className="text-xs font-medium text-muted-foreground">{fact.label}</dt>
            <dd className="min-w-0 break-words text-sm text-foreground">{fact.value}</dd>
          </div>
        ))}
      </dl>
      {footer ? <div className="border-t border-border p-4">{footer}</div> : null}
    </Card>
  );
}
