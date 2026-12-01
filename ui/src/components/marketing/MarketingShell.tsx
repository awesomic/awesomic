import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import {
  MarketingFooterProductLinks,
  MarketingMobileProductLinks,
  MarketingNavProductLinks,
  MarketingTalentLink,
} from "./MarketingProductLinks";

interface MarketingShellProps {
  children: ReactNode;
  nav?: boolean;
  footer?: boolean;
  mainClassName?: string;
  bgClassName?: string;
}

interface MarketingPageHeaderProps {
  eyebrow?: string;
  title: string;
  gradientTitle?: string;
  description?: string;
}

interface MarketingAuthCardProps {
  title: string;
  eyebrow?: string;
  children: ReactNode;
}

export function MarketingNav() {
  const [open, setOpen] = useState(false);
  const publicDeployment = useInternalAdmissionMode() === "public";

  return (
    <>
      <nav className="fixed inset-x-0 top-0 z-50 border-b border-border/50 bg-white/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-wide items-center justify-between gap-12 px-6 md:px-20">
          <div className="hidden flex-1 items-center gap-8 md:flex">
            <MarketingNavProductLinks publicDeployment={publicDeployment} />
          </div>

          <Link to="/" aria-label="Awesomic Home" className="flex flex-1 justify-start md:flex-none md:justify-center">
            <img src="/awesomic-logo.svg" alt="Awesomic" className="h-5 w-auto" />
          </Link>

          <div className="hidden flex-1 items-center justify-end gap-8 md:flex">
            <MarketingTalentLink publicDeployment={publicDeployment} className="marketing-nav-link" />
            <Link to="/login" className="marketing-nav-link">
              Sign in
            </Link>
          </div>

          <button
            type="button"
            aria-label="Toggle menu"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="flex h-11 w-11 flex-col items-center justify-center md:hidden"
          >
            <span
              className={`mb-1 h-0.5 w-5 rounded-full bg-foreground transition-transform ${open ? "translate-y-1.5 rotate-45" : ""}`}
            />
            <span
              className={`mb-1 h-0.5 w-5 rounded-full bg-foreground transition-opacity ${open ? "opacity-0" : ""}`}
            />
            <span
              className={`h-0.5 w-5 rounded-full bg-foreground transition-transform ${open ? "-translate-y-1.5 -rotate-45" : ""}`}
            />
          </button>
        </div>
      </nav>

      {open ? (
        <div className="fixed inset-x-0 bottom-0 top-14 z-40 bg-white/95 px-6 py-6 backdrop-blur-md md:hidden">
          <div className="flex flex-col gap-6">
            <MarketingMobileProductLinks publicDeployment={publicDeployment} onNavigate={() => setOpen(false)} />
            <MarketingTalentLink
              publicDeployment={publicDeployment}
              className="border-b border-border-light py-3 text-lg font-medium"
            />
            <Link
              to="/login"
              onClick={() => setOpen(false)}
              className="border-b border-border-light py-3 text-lg font-medium"
            >
              Sign in
            </Link>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function MarketingFooter() {
  const publicDeployment = useInternalAdmissionMode() === "public";
  return (
    <footer className="border-t border-border-light px-6 py-12">
      <div className="mx-auto flex max-w-content flex-col items-center justify-between gap-6 text-center md:flex-row md:text-left">
        <div className="font-display text-base font-semibold text-foreground">Awesomic</div>
        <nav aria-label="Footer navigation" className="flex flex-wrap items-center justify-center gap-5 md:gap-8">
          <MarketingFooterProductLinks publicDeployment={publicDeployment} />
          <MarketingTalentLink
            publicDeployment={publicDeployment}
            className="text-sm text-muted-foreground transition-colors hover:text-foreground"
          />
        </nav>
        <span className="btn-black-beveled inline-flex rounded-full px-5 py-2 text-sm font-semibold tracking-wide">
          Made by Awesomic
        </span>
      </div>
    </footer>
  );
}

export function MarketingPageHeader({ eyebrow, title, gradientTitle, description }: MarketingPageHeaderProps) {
  return (
    <div className="mx-auto max-w-3xl text-center">
      {eyebrow ? <p className="marketing-eyebrow mb-3">{eyebrow}</p> : null}
      <h1 className="font-display text-4xl font-bold leading-tight tracking-tight text-foreground md:text-6xl">
        {title}
        {gradientTitle ? <span className="homepage-gradient-text block">{gradientTitle}</span> : null}
      </h1>
      {description ? <p className="marketing-copy mx-auto mt-6 max-w-2xl">{description}</p> : null}
    </div>
  );
}

export function MarketingAuthCard({ title, eyebrow, children }: MarketingAuthCardProps) {
  return (
    <div className="w-full max-w-md rounded-3xl border border-border bg-white p-6 shadow-xl sm:p-8">
      <div className="mb-6 text-center">
        {eyebrow ? <p className="marketing-eyebrow mb-3">{eyebrow}</p> : null}
        <h1 className="font-display text-3xl font-semibold text-foreground">{title}</h1>
      </div>
      {children}
    </div>
  );
}

export function MarketingShell({
  children,
  nav = true,
  footer = true,
  mainClassName = "",
  bgClassName = "bg-app-bg",
}: MarketingShellProps) {
  return (
    <div className={`h-dvh overflow-y-auto ${bgClassName} text-foreground`}>
      {nav ? <MarketingNav /> : null}
      <main className={mainClassName}>{children}</main>
      {footer ? <MarketingFooter /> : null}
    </div>
  );
}
