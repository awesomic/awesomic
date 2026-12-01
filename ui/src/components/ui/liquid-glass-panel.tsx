import { cva, type VariantProps } from "class-variance-authority";
import { type ComponentProps, type CSSProperties, useId } from "react";
import { cn } from "./cn";
import "./liquid-glass-panel.css";

const liquidGlassPanelVariants = cva("liquid-glass-panel", {
  variants: {
    strength: {
      regular: "liquid-glass-panel--regular",
      subtle: "liquid-glass-panel--subtle",
      crystal: "liquid-glass-panel--crystal",
      strong: "liquid-glass-panel--strong",
    },
  },
  defaultVariants: {
    strength: "regular",
  },
});

type LiquidGlassStyle = CSSProperties & {
  "--liquid-glass-filter": string;
  "--liquid-glass-radius"?: Exclude<CSSProperties["borderRadius"], number>;
};

export type LiquidGlassPanelProps = ComponentProps<"div"> &
  VariantProps<typeof liquidGlassPanelVariants> & {
    contentClassName?: string;
    radius?: Exclude<CSSProperties["borderRadius"], number>;
  };

export function LiquidGlassPanel({
  children,
  className,
  contentClassName,
  radius,
  strength,
  style,
  ...props
}: LiquidGlassPanelProps) {
  const filterId = `liquid-glass-${useId().replaceAll(":", "")}`;
  const displacementScale = strength === "subtle" ? 6 : strength === "crystal" ? 9 : strength === "strong" ? 12 : 11;
  const liquidGlassStyle: LiquidGlassStyle = {
    ...style,
    "--liquid-glass-filter": `url("#${filterId}")`,
    ...(radius === undefined ? {} : { "--liquid-glass-radius": radius }),
  };

  return (
    <div
      data-liquid-glass-panel
      data-strength={strength ?? "regular"}
      className={cn(liquidGlassPanelVariants({ strength }), className)}
      style={liquidGlassStyle}
      {...props}
    >
      <svg className="liquid-glass-panel__filter" aria-hidden="true" focusable="false">
        <filter id={filterId} x="-15%" y="-15%" width="130%" height="130%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.004 0.004" numOctaves="1" seed="92" result="noise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="noise"
            scale={displacementScale}
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </svg>
      <div className="liquid-glass-panel__backdrop" aria-hidden="true" />
      <div className="liquid-glass-panel__refraction" aria-hidden="true" />
      <div className="liquid-glass-panel__highlight" aria-hidden="true" />
      <div className={cn("liquid-glass-panel__content", contentClassName)}>{children}</div>
    </div>
  );
}

export { liquidGlassPanelVariants };
