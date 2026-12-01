export const MEDIA_CLASS = "relative size-full overflow-hidden rounded-xl border border-border bg-muted";
export const STAGE_CLASS = "pointer-events-none flex flex-col p-5 select-none";
export const PANEL_CLASS =
  "rounded-xl border border-border bg-background shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-16px_rgb(0_0_0/0.22)]";

export const EXAMPLE_CARDS = [
  { src: "/onboarding/example-stratum.webp", title: "Stratum — Landing page", category: "Landing page" },
  { src: "/onboarding/example-procura.webp", title: "PROCURA — Landing page", category: "Landing page" },
  { src: "/onboarding/example-latheon.webp", title: "Latheon — Landing page", category: "Landing page" },
  { src: "/onboarding/example-avela.webp", title: "AVELA — Hero", category: "Landing page" },
  { src: "/onboarding/example-novae.webp", title: "NOVAE — Hero", category: "Landing page" },
] as const;

export type ExampleCard = (typeof EXAMPLE_CARDS)[number];

export const TEAMMATE_AVATARS = [
  { src: "/onboarding/avatars/teammate-1.webp", initials: "T1" },
  { src: "/onboarding/avatars/teammate-2.webp", initials: "T2" },
] as const;
export const PHONE_SCREEN = { src: "/onboarding/phone-board.webp", width: 780, height: 1688 } as const;
export const APP_ICON = "/icons/icon-192.png";
