import { cva } from "class-variance-authority";
import { useState } from "react";
import { resolveAppLogoUrl } from "@/api/apps";
import { cn } from "@/components/ui";
import { appInitials } from "@/lib/apps-connect";

// The plate stays white in both themes: third-party logos are drawn for a light
// background and several (Notion, GitHub) disappear on a dark one.
const plateVariants = cva(
  "inline-flex shrink-0 items-center justify-center overflow-hidden border border-border bg-white font-semibold text-neutral-600",
  {
    variants: {
      size: {
        /** Inline with a chat row or a line of text. */
        xs: "size-4 rounded-sm text-xs leading-none",
        /** A timeline icon, the size of the lucide icons beside it. */
        sm: "size-5 rounded-md text-xs leading-none tracking-tighter",
        md: "size-9 rounded-lg text-xs",
        lg: "size-12 rounded-xl text-sm",
      },
    },
    defaultVariants: { size: "md" },
  },
);

const imageVariants = cva("object-contain", {
  variants: { size: { xs: "size-3", sm: "size-3.5", md: "size-5", lg: "size-7" } },
  defaultVariants: { size: "md" },
});

interface AppLogoProps {
  name: string;
  logoUrl: string;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}

/** An app's logo on a white rounded plate; its initials when the image fails to load. */
export function AppLogo({ name, logoUrl, size = "md", className }: AppLogoProps) {
  // Keyed by URL: a logo that arrives after a failed one still gets its chance.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = logoUrl !== "" && failedUrl !== logoUrl;
  return (
    <span aria-hidden className={cn(plateVariants({ size }), className)}>
      {showImage ? (
        <img
          src={resolveAppLogoUrl(logoUrl)}
          alt=""
          className={imageVariants({ size })}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(logoUrl)}
        />
      ) : size === "xs" ? (
        // One letter is all a 16 px plate can hold legibly.
        appInitials(name).slice(0, 1)
      ) : (
        appInitials(name)
      )}
    </span>
  );
}
