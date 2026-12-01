/** A small labelled value tile on the Usage page. */
export function UsageMiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 truncate font-mono text-sm font-medium text-foreground">{value}</p>
    </div>
  );
}
