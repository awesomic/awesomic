import { Check, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui";
import { displayEmail } from "@/lib/display-email";
import { canSwitchHost, getNativeHosts, switchNativeHost } from "@/lib/native-qr-bridge";
import { type EnvironmentOption, environmentSwitchOptions } from "@/lib/qr-login-code";

/**
 * The app's Studio / Super switch: under the account header, and on the sign-in page so a
 * signed-out app can get back to where it is signed in. Shows only in the app, and only
 * when it is signed in to another environment too. Tapping a row restarts the app there.
 */
export function EnvironmentSwitcher({
  title,
  currentEmail,
  othersOnly = false,
  className,
}: {
  title: string;
  currentEmail?: string;
  /** The sign-in page lists only where the app is signed in elsewhere. */
  othersOnly?: boolean;
  className?: string;
}) {
  const [options, setOptions] = useState<EnvironmentOption[] | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);

  useEffect(() => {
    if (!canSwitchHost()) return;
    let active = true;
    void getNativeHosts().then((hosts) => {
      if (active && hosts) setOptions(environmentSwitchOptions(hosts, { offerDefault: othersOnly }));
    });
    return () => {
      active = false;
    };
  }, [othersOnly]);

  if (!options) return null;

  async function switchTo(origin: string) {
    if (switching) return;
    setSwitching(origin);
    if (!(await switchNativeHost({ origin }))) {
      setSwitching(null);
      toast.error("Couldn't switch environment. Try again.");
    }
  }

  return (
    <div className={className}>
      <p className="px-1 pb-1.5 text-xs font-medium text-muted-foreground">{title}</p>
      <section
        className="divide-y divide-border overflow-hidden rounded-lg border border-border"
        aria-label="Environment"
      >
        {options
          .filter((option) => !(othersOnly && option.current))
          .map((option) =>
            option.current ? (
              <div key={option.origin} className="flex min-h-12 items-center gap-3 px-4 py-2" aria-current="true">
                <Check aria-hidden="true" className="size-4 shrink-0 text-foreground" />
                <div className="grid min-w-0 flex-1">
                  <span className="text-sm font-medium text-foreground">{option.label}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {(displayEmail(option.email) ?? currentEmail)
                      ? `Signed in as ${displayEmail(option.email) ?? currentEmail}`
                      : "You're here"}
                  </span>
                </div>
              </div>
            ) : (
              <Button
                key={option.origin}
                type="button"
                variant="row"
                disabled={switching !== null}
                className={othersOnly ? "!pl-4" : "!pl-11"}
                onClick={() => void switchTo(option.origin)}
              >
                <span className="grid min-w-0 flex-1 text-left">
                  <span className="truncate">{option.label}</span>
                  {displayEmail(option.email) ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {displayEmail(option.email)}
                    </span>
                  ) : null}
                </span>
                <span className="text-xs font-normal text-muted-foreground">
                  {switching === option.origin ? "Switching…" : "Switch"}
                </span>
                <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
              </Button>
            ),
          )}
      </section>
    </div>
  );
}
