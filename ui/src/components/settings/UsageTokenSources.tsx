import type { UsageTokenCounts } from "@/api/usage";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui";
import { HOSTING_COPY } from "@/lib/credits-name";

const count = new Intl.NumberFormat("en-US");

/** Keep cache counters separate: providers report cached input differently. */
export function UsageTokenSources({
  studio,
  subscription,
}: {
  studio: UsageTokenCounts;
  subscription: UsageTokenCounts;
}) {
  return (
    <section className="grid gap-3 sm:grid-cols-2" aria-label="Tokens by payment source">
      <TokenCard title="Studio tokens" description={HOSTING_COPY.studioTokensDescription} tokens={studio} />
      <TokenCard
        title="Personal connection tokens"
        description={HOSTING_COPY.personalTokensDescription}
        tokens={subscription}
      />
    </section>
  );
}

function TokenCard({ title, description, tokens }: { title: string; description: string; tokens: UsageTokenCounts }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
          <TokenCount label="Input" value={tokens.inputTokens} />
          <TokenCount label="Output" value={tokens.outputTokens} />
          <TokenCount label="Cache read" value={tokens.cacheReadInputTokens} />
          <TokenCount label="Cache write" value={tokens.cacheCreationInputTokens} />
        </dl>
      </CardContent>
    </Card>
  );
}

function TokenCount({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-all font-mono tabular-nums">{count.format(value)}</dd>
    </div>
  );
}
