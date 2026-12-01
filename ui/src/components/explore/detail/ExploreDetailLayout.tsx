import type { ReactNode } from "react";

export function ExploreDetailLayout({
  stage,
  title,
  description,
  body,
  trust,
  actions,
}: {
  stage?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  body?: ReactNode;
  trust?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="grid w-full min-w-0 max-w-full grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0 space-y-6">
        {stage}
        <section className="space-y-3">
          <div>{title}</div>
          {description ? <div className="text-sm leading-relaxed text-muted-foreground">{description}</div> : null}
        </section>
        {body}
      </div>
      <aside className="w-full min-w-0 max-w-full space-y-4 lg:sticky lg:top-0 lg:self-start">
        {actions}
        {trust}
      </aside>
    </div>
  );
}
