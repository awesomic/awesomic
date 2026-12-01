import { type CSSProperties, useId } from "react";

// The checkout's waiting illustration. It is a drawing, not an icon, so it lives in its own file: a
// dotted globe turning under coins that fly from a card to the other side of the world, a lock for the
// bank's check, a ring while the plan is set up, a check mark that turns green with a few sparks at the end, and, if the payment is refused, a coin that turns back to the card.
// Everything sits inside the 240 x 144 box (the svg clips what leaves it), uses theme tokens only, and
// stands still for people who ask for less motion (see `.pay-*` in styles/animations.css).

export type PaymentSceneKind = "send" | "bank" | "setup" | "done" | "failed";

const ARC = "M30 112 Q120 -28 210 112";
const COINS = [
  { delay: "0s", ghosts: [0.1, 0.2] },
  { delay: "-1.07s", ghosts: [0.1, 0.2] },
  { delay: "-2.13s", ghosts: [0.1, 0.2] },
] as const;

/** The sparks that leave the check: [angle in degrees, how far they travel, colour token]. Even rings, so it reads as a burst. */
const STREAKS: readonly [number, number, string][] = Array.from({ length: 12 }, (_, i) => [
  15 + i * 30,
  42 + (i % 3) * 7,
  ["--pay-green", "--pay-green-soft", "--pay-green-deep"][i % 3] ?? "--pay-green",
]);
const DOTS: readonly [number, number, number, string][] = Array.from({ length: 12 }, (_, i) => [
  i * 30,
  54 + (i % 2) * 8,
  i % 2 === 0 ? 1.8 : 1.2,
  ["--pay-green-soft", "--pay-green", "--pay-green-soft"][i % 3] ?? "--pay-green",
]);

function sparkStyle(distance: number, delay: number): CSSProperties {
  return { "--dist": `${distance}px`, animationDelay: `${0.72 + delay}s` } as CSSProperties;
}

function Globe({ ids }: { ids: { clip: string; fade: string; mask: string; dots: string } }) {
  return (
    <g>
      <defs>
        <clipPath id={ids.clip}>
          <circle cx="120" cy="78" r="46" />
        </clipPath>
        <radialGradient id={ids.fade}>
          <stop offset="0.3" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0.12" />
        </radialGradient>
        <mask id={ids.mask}>
          <circle cx="120" cy="78" r="46" fill={`url(#${ids.fade})`} />
        </mask>
        <pattern id={ids.dots} width="10" height="10" patternUnits="userSpaceOnUse">
          <circle cx="5" cy="5" r="1.15" fill="var(--muted-foreground)" />
        </pattern>
      </defs>
      <circle cx="120" cy="78" r="46" fill="var(--background)" stroke="var(--border)" strokeWidth="1.25" />
      <g clipPath={`url(#${ids.clip})`}>
        <g mask={`url(#${ids.mask})`}>
          <rect className="pay-globe-dots" x="60" y="30" width="140" height="96" fill={`url(#${ids.dots})`} />
        </g>
        <ellipse cx="120" cy="78" rx="46" ry="14" fill="none" stroke="var(--border)" strokeWidth="1" />
        <ellipse cx="120" cy="78" rx="18" ry="46" fill="none" stroke="var(--border)" strokeWidth="1" />
      </g>
    </g>
  );
}

function Card({ nudge = false }: { nudge?: boolean }) {
  return (
    <g className={nudge ? "pay-nudge" : undefined}>
      <rect
        x="14"
        y="99"
        width="32"
        height="22"
        rx="4.5"
        fill="var(--background)"
        stroke="var(--foreground)"
        strokeWidth="1.5"
      />
      <rect x="14" y="105" width="32" height="4" fill="var(--foreground)" />
      <rect x="19" y="113" width="8" height="3.5" rx="1" fill="var(--muted-foreground)" />
    </g>
  );
}

function Destination({ ripples }: { ripples: boolean }) {
  return (
    <g>
      {ripples && (
        <>
          <circle
            className="pay-ripple"
            cx="210"
            cy="112"
            r="11"
            fill="none"
            stroke="var(--foreground)"
            strokeWidth="1.25"
          />
          <circle
            className="pay-ripple pay-ripple-late"
            cx="210"
            cy="112"
            r="11"
            fill="none"
            stroke="var(--foreground)"
            strokeWidth="1.25"
          />
        </>
      )}
      <circle cx="210" cy="112" r="11" fill="var(--background)" stroke="var(--foreground)" strokeWidth="1.5" />
      <circle cx="210" cy="112" r="3.5" fill="var(--foreground)" />
    </g>
  );
}

function Coins() {
  return (
    <g>
      {COINS.map(({ delay, ghosts }) => (
        <g key={delay}>
          {ghosts.map((opacity, index) => (
            <g key={opacity} opacity={opacity}>
              <circle
                className="pay-fly"
                r={8 - index * 1.5}
                fill="var(--foreground)"
                style={{ offsetPath: `path("${ARC}")`, animationDelay: `calc(${delay} + ${(index + 1) * 0.11}s)` }}
              />
            </g>
          ))}
          <g className="pay-fly" style={{ offsetPath: `path("${ARC}")`, animationDelay: delay }}>
            <circle r="8.5" fill="var(--foreground)" />
            <circle r="6.6" fill="none" stroke="var(--background)" strokeWidth="0.7" opacity="0.5" />
            <text
              y="0.6"
              textAnchor="middle"
              dominantBaseline="central"
              fontSize="10.5"
              fontWeight="700"
              fill="var(--background)"
              style={{ fontFamily: "inherit" }}
            >
              $
            </text>
          </g>
        </g>
      ))}
    </g>
  );
}

/** A refused payment: the coin gets part of the way, turns around and goes back to the card. Nothing was taken. */
function Refused() {
  return (
    <g>
      <path d={ARC} fill="none" stroke="var(--border)" strokeWidth="1.25" strokeDasharray="3 5" />
      <Card nudge />
      <g>
        <circle
          className="pay-refuse-ring"
          cx="210"
          cy="112"
          r="11"
          fill="none"
          stroke="var(--destructive)"
          strokeWidth="1.25"
        />
        <circle cx="210" cy="112" r="11" fill="var(--background)" stroke="var(--destructive)" strokeWidth="1.5" />
        <path d="M206 108 l8 8 M214 108 l-8 8" stroke="var(--destructive)" strokeWidth="1.75" strokeLinecap="round" />
      </g>
      <g className="pay-return" style={{ offsetPath: `path("${ARC}")` }}>
        <circle r="8.5" fill="var(--foreground)" />
        <circle r="6.6" fill="none" stroke="var(--background)" strokeWidth="0.7" opacity="0.5" />
        <text
          y="0.6"
          textAnchor="middle"
          dominantBaseline="central"
          fontSize="10.5"
          fontWeight="700"
          fill="var(--background)"
          style={{ fontFamily: "inherit" }}
        >
          $
        </text>
      </g>
    </g>
  );
}

function Lock() {
  return (
    <g>
      <circle
        className="pay-ripple"
        cx="120"
        cy="78"
        r="20"
        fill="none"
        stroke="var(--foreground)"
        strokeWidth="1.25"
      />
      <circle
        className="pay-ripple pay-ripple-late"
        cx="120"
        cy="78"
        r="20"
        fill="none"
        stroke="var(--foreground)"
        strokeWidth="1.25"
      />
      <circle cx="120" cy="78" r="20" fill="var(--background)" stroke="var(--foreground)" strokeWidth="1.5" />
      <g
        className="pay-lock"
        fill="none"
        stroke="var(--foreground)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="112.5" y="78" width="15" height="11" rx="2.5" fill="var(--foreground)" />
        <path d="M115.5 78 v-4 a4.5 4.5 0 0 1 9 0 v4" />
      </g>
    </g>
  );
}

function Done() {
  return (
    <g>
      <circle className="pay-glow" cx="120" cy="72" r="30" fill="none" stroke="var(--pay-green)" strokeWidth="1.25" />
      <g className="pay-pop">
        <circle cx="120" cy="72" r="30" fill="var(--background)" />
        <circle className="pay-tint" cx="120" cy="72" r="30" fill="var(--pay-green)" />
        <circle
          className="pay-draw-ring"
          cx="120"
          cy="72"
          r="30"
          fill="none"
          stroke="var(--foreground)"
          strokeWidth="2.25"
          strokeLinecap="round"
          transform="rotate(-90 120 72)"
        />
        <path
          className="pay-draw-check"
          d="M106 73 l10 10 l19 -21"
          fill="none"
          stroke="var(--foreground)"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <g className="pay-sparks">
        {STREAKS.map(([angle, distance, token], i) => (
          <g key={`s${angle}`} transform={`translate(120 72) rotate(${angle})`}>
            <rect
              className="pay-spark"
              x="-3.5"
              y="-0.6"
              width="7"
              height="1.2"
              rx="0.6"
              fill={`var(${token})`}
              style={sparkStyle(distance, (i % 4) * 0.025)}
            />
          </g>
        ))}
        {DOTS.map(([angle, distance, radius, token], i) => (
          <g key={`d${angle}`} transform={`translate(120 72) rotate(${angle})`}>
            <circle
              className="pay-spark"
              r={radius}
              fill={`var(${token})`}
              style={sparkStyle(distance, 0.02 + (i % 3) * 0.03)}
            />
          </g>
        ))}
      </g>
    </g>
  );
}

export function PaymentScene({ kind }: { kind: PaymentSceneKind }) {
  const raw = useId();
  const base = raw.replace(/:/g, "");
  const ids = { clip: `${base}-clip`, fade: `${base}-fade`, mask: `${base}-mask`, dots: `${base}-dots` };
  const globe = kind !== "done";
  const faded = kind === "failed";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 240 144"
      className="pay-scene h-36 w-60 shrink-0 overflow-hidden"
      data-scene={kind}
    >
      {globe && (
        <g opacity={faded ? 0.55 : 1}>
          <Globe ids={ids} />
        </g>
      )}
      {kind === "send" && (
        <>
          <path
            className="pay-arc"
            d={ARC}
            fill="none"
            stroke="var(--border)"
            strokeWidth="1.25"
            strokeDasharray="3 5"
          />
          <Card />
          <Destination ripples />
          <Coins />
        </>
      )}
      {kind === "bank" && <Lock />}
      {kind === "setup" && (
        <>
          <circle
            className="pay-ring"
            cx="120"
            cy="78"
            r="55"
            fill="none"
            stroke="var(--foreground)"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeDasharray="46 300"
          />
          <Card />
          <Destination ripples={false} />
        </>
      )}
      {kind === "done" && <Done />}
      {kind === "failed" && <Refused />}
    </svg>
  );
}
