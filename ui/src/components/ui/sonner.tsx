import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, type ToasterProps } from "sonner";

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();
  const themeValue = (theme ?? "system") as NonNullable<ToasterProps["theme"]>;

  return (
    <Sonner
      theme={themeValue}
      className="toaster group"
      // Sonner's own offsets (24px, 16px under its 600px phone layout) measure
      // from the screen edge, so each one adds that side's safe-area inset: a
      // top-right toast on the iPhone Duo's inner screen (669px wide, desktop
      // layout here) would sit under the status bar, and on a phone held
      // sideways under the Dynamic Island. The insets are 0 on desktop.
      offset={{
        top: "calc(var(--app-inset-top) + 24px)",
        right: "calc(var(--app-inset-right) + 24px)",
        bottom: "calc(var(--app-inset-bottom) + 24px)",
        left: "calc(var(--app-inset-left) + 24px)",
      }}
      mobileOffset={{
        top: "calc(var(--app-inset-top) + 1rem)",
        right: "calc(var(--app-inset-right) + 1rem)",
        bottom: "calc(var(--app-inset-bottom) + 1rem)",
        left: "calc(var(--app-inset-left) + 1rem)",
      }}
      // A top-right toast opens inside the desktop shell's window-drag band, which
      // would swallow its close button. The carve-out has to sit on the toast: the
      // element Sonner renders around them is zero-height, so marking it subtracts
      // an empty rectangle. A modal dialog turns pointer events off on the page
      // behind it; the toast turns them back on, so its buttons work over a dialog.
      toastOptions={{ className: "app-region-no-drag pointer-events-auto" }}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
