import { Minus, Pipette, Plus } from "lucide-react";
import { type ReactElement, useRef, useState } from "react";
import { RgbaColorPicker } from "react-colorful";
import {
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { formatCssColor, parseCssColor, type Rgba, rgbaToHex6 } from "@/lib/preview-color";
import { DEFAULT_GRADIENT, type Gradient, type GradientType } from "@/lib/preview-gradient";
import { type Paint, paintPreviewValue } from "@/lib/preview-paint";
import { cn } from "@/lib/utils";
import { uuid } from "@/utils/uuid";
import { useDraft } from "./use-draft";

const CHECKERBOARD = "repeating-conic-gradient(#e5e5e5 0% 25%, #ffffff 0% 50%) 0 / 10px 10px";

const NO_SPINNER =
  "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function solidToGradient(color: string): Gradient {
  return {
    ...DEFAULT_GRADIENT,
    stops: [
      { color, position: 0 },
      { color: "#ffffff", position: 100 },
    ],
  };
}

function Swatch({ value, className }: { value: string; className?: string }): ReactElement {
  return (
    <span
      className={cn("shrink-0 overflow-hidden rounded-sm ring-1 ring-border", className)}
      style={{ background: CHECKERBOARD }}
    >
      <span className="block size-full" style={{ background: value }} />
    </span>
  );
}

function EyeDropperButton({ onPick }: { onPick: (hex: string) => void }): ReactElement | null {
  if (typeof window === "undefined" || !("EyeDropper" in window)) return null;
  const open = async () => {
    try {
      const Ctor = (window as unknown as { EyeDropper: new () => { open: () => Promise<{ sRGBHex: string }> } })
        .EyeDropper;
      const result = await new Ctor().open();
      onPick(result.sRGBHex);
    } catch {
      return;
    }
  };
  return (
    <Button
      variant="outline"
      size="icon-sm"
      className="size-8 shrink-0"
      aria-label="Pick color from screen"
      onClick={open}
    >
      <Pipette className="size-3.5" />
    </Button>
  );
}

function HexField({ rgba, onChange, className }: { rgba: Rgba; onChange: (c: Rgba) => void; className?: string }) {
  const hex = rgbaToHex6(rgba).slice(1).toUpperCase();
  const { draft, setDraft, focusProps } = useDraft(hex);
  return (
    <Input
      {...focusProps}
      value={draft}
      spellCheck={false}
      className={cn("h-8 font-mono text-xs uppercase", className)}
      onChange={(e) => {
        const next = e.target.value.replace(/[^0-9a-f]/gi, "").slice(0, 6);
        setDraft(next);
        if (/^[0-9a-f]{6}$/i.test(next)) onChange({ ...parseCssColor(`#${next}`), a: rgba.a });
      }}
    />
  );
}

function ByteField({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const { draft, setDraft, focusProps } = useDraft(String(value));
  return (
    <Input
      {...focusProps}
      type="number"
      min="0"
      max="255"
      value={draft}
      className={cn("h-8 px-1.5 text-center text-xs", NO_SPINNER)}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isFinite(n)) onChange(clampByte(n));
      }}
    />
  );
}

function OpacityField({ rgba, onChange }: { rgba: Rgba; onChange: (c: Rgba) => void }) {
  const pct = Math.round(rgba.a * 100);
  const { draft, setDraft, focusProps } = useDraft(String(pct));
  return (
    <div className="flex h-8 w-16 shrink-0 items-center gap-0.5">
      <Input
        {...focusProps}
        type="number"
        min="0"
        max="100"
        value={draft}
        className={cn("h-8 px-1.5 text-xs", NO_SPINNER)}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== "" && Number.isFinite(n))
            onChange({ ...rgba, a: Math.max(0, Math.min(100, n)) / 100 });
        }}
      />
      <span className="text-muted-foreground text-xs">%</span>
    </div>
  );
}

function ColorInputsRow({ rgba, onChange }: { rgba: Rgba; onChange: (c: Rgba) => void }): ReactElement {
  const [model, setModel] = useState<"hex" | "rgb">("hex");
  return (
    <div className="flex items-center gap-1.5">
      <EyeDropperButton onPick={(hex) => onChange({ ...parseCssColor(hex), a: rgba.a })} />
      <Select value={model} onValueChange={(v) => v && setModel(v as "hex" | "rgb")}>
        <SelectTrigger size="sm" className="h-8 w-16 shrink-0 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="hex">Hex</SelectItem>
          <SelectItem value="rgb">RGB</SelectItem>
        </SelectContent>
      </Select>
      {model === "hex" ? (
        <HexField rgba={rgba} onChange={onChange} className="flex-1" />
      ) : (
        <div className="flex flex-1 gap-1">
          <ByteField value={rgba.r} onChange={(r) => onChange({ ...rgba, r })} />
          <ByteField value={rgba.g} onChange={(g) => onChange({ ...rgba, g })} />
          <ByteField value={rgba.b} onChange={(b) => onChange({ ...rgba, b })} />
        </div>
      )}
      <OpacityField rgba={rgba} onChange={onChange} />
    </div>
  );
}

function SolidPanel({ color, onChange }: { color: string; onChange: (css: string) => void }): ReactElement {
  const rgba = parseCssColor(color);
  const set = (c: Rgba) => onChange(formatCssColor(c));
  return (
    <div className="flex flex-col gap-2.5">
      <RgbaColorPicker color={rgba} onChange={set} className="!h-40 !w-full" />
      <ColorInputsRow rgba={rgba} onChange={set} />
    </div>
  );
}

function StopRow({
  stop,
  active,
  canRemove,
  onSelect,
  onColor,
  onPosition,
  onRemove,
}: {
  stop: { color: string; position: number };
  active: boolean;
  canRemove: boolean;
  onSelect: () => void;
  onColor: (c: Rgba) => void;
  onPosition: (p: number) => void;
  onRemove: () => void;
}): ReactElement {
  const rgba = parseCssColor(stop.color);
  const pos = useDraft(String(Math.round(stop.position)));
  return (
    <div
      className={cn("flex items-center gap-1.5 rounded-md p-1", active && "bg-muted")}
      onClick={onSelect}
      onKeyDown={(e) => e.key === "Enter" && onSelect()}
      role="button"
      tabIndex={0}
    >
      <div className="flex h-7 w-16 shrink-0 items-center gap-0.5">
        <Input
          {...pos.focusProps}
          type="number"
          min="0"
          max="100"
          value={pos.draft}
          className={cn("h-7 px-1.5 text-xs", NO_SPINNER)}
          onChange={(e) => {
            pos.setDraft(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value !== "" && Number.isFinite(n)) onPosition(Math.max(0, Math.min(100, n)));
          }}
        />
        <span className="text-muted-foreground text-xs">%</span>
      </div>
      <Swatch value={stop.color} className="size-5" />
      <HexField rgba={rgba} onChange={onColor} className="h-7 flex-1" />
      <OpacityField rgba={rgba} onChange={onColor} />
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-7 shrink-0"
        aria-label="Remove stop"
        disabled={!canRemove}
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
      >
        <Minus className="size-3.5" />
      </Button>
    </div>
  );
}

function GradientPanel({ gradient, onChange }: { gradient: Gradient; onChange: (g: Gradient) => void }): ReactElement {
  const [active, setActive] = useState(0);
  // Stable per-stop keys so each row's local draft state follows its stop across
  // sorts and removals. Kept index-aligned with `gradient.stops`; add/remove
  // splice this in lockstep, and the length guard reseeds on external changes.
  const idsRef = useRef<string[]>([]);
  if (idsRef.current.length !== gradient.stops.length) {
    idsRef.current = gradient.stops.map((_, i) => idsRef.current[i] ?? uuid());
  }
  const index = Math.min(active, gradient.stops.length - 1);
  const stop = gradient.stops[index];
  const rgba = parseCssColor(stop?.color);

  const patchStop = (patch: Partial<{ color: string; position: number }>) =>
    onChange({ ...gradient, stops: gradient.stops.map((s, i) => (i === index ? { ...s, ...patch } : s)) });
  const setStopColor = (c: Rgba) => patchStop({ color: formatCssColor(c) });

  const addStop = () => {
    const positions = gradient.stops.map((s) => s.position);
    const maxPos = Math.max(...positions);
    const maxIdx = positions.indexOf(maxPos);
    const secondMax = positions.filter((_, i) => i !== maxIdx).reduce((m, p) => Math.max(m, p), 0);
    const movedPos = Math.round((secondMax + 100) / 2);
    const color = gradient.stops[maxIdx]?.color ?? "#ffffff";
    const stops = gradient.stops.map((s, i) => (i === maxIdx ? { ...s, position: movedPos } : s));
    stops.push({ color, position: 100 });
    idsRef.current = [...idsRef.current, uuid()];
    onChange({ ...gradient, stops });
    setActive(stops.length - 1);
  };
  const removeStop = (i: number) => {
    if (gradient.stops.length <= 2) return;
    idsRef.current = idsRef.current.filter((_, j) => j !== i);
    onChange({ ...gradient, stops: gradient.stops.filter((_, j) => j !== i) });
    setActive(0);
  };

  return (
    <div className="flex flex-col gap-2.5">
      <Select value={gradient.type} onValueChange={(v) => v && onChange({ ...gradient, type: v as GradientType })}>
        <SelectTrigger size="sm" className="h-8 w-full text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="linear">Linear</SelectItem>
          <SelectItem value="radial">Radial</SelectItem>
        </SelectContent>
      </Select>

      <RgbaColorPicker color={rgba} onChange={setStopColor} className="!h-32 !w-full" />

      <div className="flex items-center justify-between">
        <span className="font-medium text-muted-foreground text-xs">Stops</span>
        <Button variant="ghost" size="icon-sm" className="size-6" aria-label="Add stop" onClick={addStop}>
          <Plus className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-col gap-0.5">
        {gradient.stops
          .map((s, i) => ({ s, i }))
          .sort((a, b) => a.s.position - b.s.position)
          .map(({ s, i }) => (
            <StopRow
              key={idsRef.current[i]}
              stop={s}
              active={i === index}
              canRemove={gradient.stops.length > 2}
              onSelect={() => setActive(i)}
              onColor={(c) =>
                onChange({
                  ...gradient,
                  stops: gradient.stops.map((x, j) => (j === i ? { ...x, color: formatCssColor(c) } : x)),
                })
              }
              onPosition={(p) =>
                onChange({ ...gradient, stops: gradient.stops.map((x, j) => (j === i ? { ...x, position: p } : x)) })
              }
              onRemove={() => removeStop(i)}
            />
          ))}
      </div>

      {gradient.type === "linear" && (
        <label className="flex items-center gap-2 text-muted-foreground text-xs">
          <span className="w-10 shrink-0">Angle</span>
          <input
            type="range"
            min={0}
            max={360}
            value={gradient.angle}
            onChange={(e) => onChange({ ...gradient, angle: Number(e.target.value) })}
            className="flex-1 accent-primary"
          />
          <span className="w-9 text-right tabular-nums">{gradient.angle}°</span>
        </label>
      )}
    </div>
  );
}

/**
 * Mira-styled color control: an input-like trigger (swatch thumbnail + value)
 * that opens a Figma-style popover. Supports solid colors (with alpha and
 * hex/RGB input modes) and linear / radial gradients on any target. Emits an
 * abstract `Paint`; the caller maps it to concrete declarations (text vs. fill).
 */
export function ColorField({
  paint,
  onChange,
  allowGradient = true,
  ariaLabel,
}: {
  paint: Paint;
  onChange: (paint: Paint) => void;
  allowGradient?: boolean;
  ariaLabel?: string;
}): ReactElement {
  const preview = paintPreviewValue(paint);
  const label =
    paint.kind === "gradient"
      ? paint.gradient.type === "radial"
        ? "Radial"
        : "Linear"
      : rgbaToHex6(parseCssColor(paint.color)).slice(1).toUpperCase();

  const toGradient = () => {
    const seed = paint.kind === "gradient" ? paint.gradient : solidToGradient(rgbaToHex6(parseCssColor(paint.color)));
    onChange({ kind: "gradient", gradient: seed });
  };
  const toSolid = () => {
    const color = paint.kind === "gradient" ? (paint.gradient.stops[0]?.color ?? "#000000") : paint.color;
    onChange({ kind: "solid", color });
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel ?? "Edit color"}
          className="cn-input flex w-full items-center gap-2 text-left"
        >
          <Swatch value={preview} className="size-4" />
          <span className="truncate font-mono text-xs">{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        className="max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto p-3"
      >
        {allowGradient && (
          <ToggleGroup
            type="single"
            value={paint.kind}
            onValueChange={(v) => (v === "gradient" ? toGradient() : v === "solid" ? toSolid() : undefined)}
            variant="outline"
            spacing={0}
            aria-label="Paint type"
            className="mb-1 w-full"
          >
            <ToggleGroupItem
              value="solid"
              className="h-7 flex-1 text-muted-foreground text-xs aria-checked:bg-muted! aria-checked:text-foreground!"
            >
              Solid
            </ToggleGroupItem>
            <ToggleGroupItem
              value="gradient"
              className="h-7 flex-1 border-l-0! text-muted-foreground text-xs aria-checked:bg-muted! aria-checked:text-foreground!"
            >
              Gradient
            </ToggleGroupItem>
          </ToggleGroup>
        )}
        {paint.kind === "gradient" ? (
          <GradientPanel gradient={paint.gradient} onChange={(gradient) => onChange({ kind: "gradient", gradient })} />
        ) : (
          <SolidPanel color={paint.color} onChange={(color) => onChange({ kind: "solid", color })} />
        )}
      </PopoverContent>
    </Popover>
  );
}
