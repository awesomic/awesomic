import {
  AlignCenter,
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignHorizontalJustifyStart,
  AlignLeft,
  AlignRight,
  Bold,
  Italic,
  Monitor,
  Replace,
  RotateCw,
  Scan,
  Smartphone,
  SquareRoundCorner,
} from "lucide-react";
import { type ComponentProps, type ReactElement, type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { writeFile } from "@/api/cwd-files";
import {
  Badge,
  Button,
  Input,
  Separator,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { Label } from "@/components/ui/label";
import { useEditModeKeys } from "@/hooks/use-edit-mode-keys";
import { blobToDataUrl } from "@/lib/blob-to-data-url";
import { alignToMargins, type BlockAlign, detectBlockAlign } from "@/lib/preview-edit-align";
import type { PreviewEditViewport } from "@/lib/preview-edit-protocol";
import { EDIT_SCOPE_HINT, EDIT_SCOPE_LABEL, resolveEditScope } from "@/lib/preview-edit-scope";
import { capabilitiesFor } from "@/lib/preview-edit-selection";
import { textFieldDisplay, wrapWithOriginalAffixes } from "@/lib/preview-edit-text-field";
import { composeTransform, parseTransform } from "@/lib/preview-edit-transform";
import { buildImageEditPaths } from "@/lib/preview-image-upload";
import { type Paint, type PaintTarget, paintFromComputed, paintToDecls } from "@/lib/preview-paint";
import { cn } from "@/lib/utils";
import { type EditSelection, useEditStore } from "@/stores/edit-store";
import { usePreviewStore } from "@/stores/preview-store";
import { uuid } from "@/utils/uuid";
import { ColorField } from "./ColorField";
import { useDraft } from "./use-draft";

/** Strip the `px` (or any unit) and return the numeric part, or "" if absent. */
function numericValue(value: string | undefined): string {
  if (!value) return "";
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? String(n) : "";
}

type NumberFieldProps = { value: string; onCommit: (raw: string) => void } & Omit<
  ComponentProps<typeof Input>,
  "value" | "onChange" | "onFocus" | "onBlur"
>;

function NumberField({ value, onCommit, ...rest }: NumberFieldProps): ReactElement {
  const { draft, setDraft, focusProps } = useDraft(value);
  return (
    <Input
      {...rest}
      type="number"
      value={draft}
      {...focusProps}
      onChange={(e) => {
        setDraft(e.target.value);
        onCommit(e.target.value);
      }}
    />
  );
}

/** The saved-CSS scope edits land in: the one the page itself renders at. */
function useEditScope(): PreviewEditViewport {
  const reported = useEditStore((s) => s.editScope);
  const viewport = usePreviewStore((s) => s.viewport);
  return resolveEditScope(reported, viewport);
}

/** Which screens the next edit reaches — always visible, so a desktop edit is
    never mistaken for one that also changes phones. */
function EditScopeChip(): ReactElement {
  const scope = useEditScope();
  const Icon = scope === "desktop" ? Monitor : Smartphone;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="max-w-full gap-1.5 font-normal text-muted-foreground">
          <Icon className="size-3 shrink-0" />
          <span className="truncate">Editing for {EDIT_SCOPE_LABEL[scope].toLowerCase()}</span>
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-64">
        {EDIT_SCOPE_HINT[scope]}
      </TooltipContent>
    </Tooltip>
  );
}

const CONTROL_LABEL = "text-muted-foreground text-xs";
const SECTION_TITLE = "mb-1 font-medium text-muted-foreground text-xs";

function segItemClass(index: number): string {
  return cn(
    "size-7 px-0 text-muted-foreground aria-checked:bg-muted! aria-checked:text-foreground!",
    index > 0 && "border-l-0!",
  );
}

/**
 * Number input with a label/icon rendered as a prefix inside the field (Figma
 * style). The affix is an absolute overlay; the input gets left padding so the
 * value never overlaps it. `padClass` uses `!` because `.style-mira .cn-input`
 * (specificity 0,2,0) would otherwise beat a bare padding utility.
 */
function AffixField({
  affix,
  padClass = "pl-7!",
  className,
  value,
  onCommit,
  ...rest
}: { affix: ReactNode; padClass?: string } & NumberFieldProps): ReactElement {
  return (
    <div className={cn("relative", className)}>
      <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-muted-foreground text-xs">
        {affix}
      </span>
      <NumberField {...rest} value={value} onCommit={onCommit} className={padClass} />
    </div>
  );
}

function TextContentSection({ selection }: { selection: EditSelection }): ReactElement | null {
  const setTextEdit = useEditStore((s) => s.setTextEdit);
  const textEdits = useEditStore((s) => s.textEdits);
  const original = selection.editableText;
  if (original === null || original.trim().length === 0) return null;

  const currentRaw = textEdits.find((t) => t.selector === selection.selector)?.value;
  const display = textFieldDisplay(original, currentRaw);

  return (
    <section className="mt-4">
      <Separator className="mb-3" />
      <h3 className={SECTION_TITLE}>Text</h3>
      <Textarea
        value={display}
        rows={3}
        onChange={(e) =>
          setTextEdit({
            selector: selection.selector,
            value: wrapWithOriginalAffixes(original, e.target.value),
            originalText: original,
          })
        }
      />
    </section>
  );
}

interface StyleControls {
  styleValue: (property: string) => string;
  apply: (property: string, value: string) => void;
  /** Apply a numeric input as a `px` value; an empty input is ignored so we
      never emit an invalid `font-size: px;`. */
  applyPx: (property: string, raw: string) => void;
}

/** Shared read/write seam for the style-driven controls (typography + appearance). */
function useStyleControls(selection: EditSelection): StyleControls {
  const edits = useEditStore((s) => s.edits);
  const setEdit = useEditStore((s) => s.setEdit);
  const viewport = useEditScope();

  const styleValue = (property: string): string => {
    const found = edits.find(
      (e) => e.viewport === viewport && e.selector === selection.selector && e.property === property,
    );
    return found?.value ?? selection.computed[property] ?? "";
  };
  const apply = (property: string, value: string) =>
    setEdit({ selector: selection.selector, property, value, viewport });
  const applyPx = (property: string, raw: string) => {
    if (raw !== "") apply(property, `${raw}px`);
  };
  return { styleValue, apply, applyPx };
}

/** Read/write seam for the color controls, mapping computed styles ⇄ `Paint`. */
function usePaintControl(
  selection: EditSelection,
  target: PaintTarget,
): { paint: Paint; setPaint: (p: Paint) => void } {
  const edits = useEditStore((s) => s.edits);
  const setEdits = useEditStore((s) => s.setEdits);
  const viewport = useEditScope();

  const merged: Record<string, string> = { ...selection.computed };
  for (const e of edits) {
    if (e.viewport === viewport && e.selector === selection.selector) merged[e.property] = e.value;
  }

  const paint = paintFromComputed(merged, target);
  const setPaint = (next: Paint) => {
    setEdits(
      paintToDecls(next, target).map((d) => ({
        selector: selection.selector,
        property: d.property,
        value: d.value,
        viewport,
      })),
    );
  };
  return { paint, setPaint };
}

function TypographySection({
  selection,
  withDivider,
}: {
  selection: EditSelection;
  withDivider: boolean;
}): ReactElement {
  const { styleValue, apply, applyPx } = useStyleControls(selection);
  const { paint, setPaint } = usePaintControl(selection, "text");

  const align = (() => {
    const v = styleValue("textAlign");
    return v === "center" || v === "right" ? v : "left";
  })();
  const isBold = Number.parseInt(styleValue("fontWeight"), 10) >= 600;
  const isItalic = styleValue("fontStyle") === "italic";

  return (
    <section className={withDivider ? "mt-4" : "mt-3"}>
      {withDivider && <Separator className="mb-3" />}
      <div className="flex flex-col gap-3">
        <div className="flex items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Text Alignment</Label>
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              value={align}
              onValueChange={(v) => v && apply("textAlign", v)}
              aria-label="Text align"
            >
              <ToggleGroupItem value="left" aria-label="Align left" className={segItemClass(0)}>
                <AlignLeft className="size-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="center" aria-label="Align center" className={segItemClass(1)}>
                <AlignCenter className="size-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="right" aria-label="Align right" className={segItemClass(2)}>
                <AlignRight className="size-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
          <ToggleGroup
            type="multiple"
            variant="outline"
            spacing={0}
            value={[isBold ? "bold" : "", isItalic ? "italic" : ""].filter(Boolean)}
            onValueChange={(next) => {
              const nowBold = next.includes("bold");
              const nowItalic = next.includes("italic");
              if (nowBold !== isBold) apply("fontWeight", nowBold ? "700" : "400");
              if (nowItalic !== isItalic) apply("fontStyle", nowItalic ? "italic" : "normal");
            }}
            aria-label="Font style"
          >
            <ToggleGroupItem value="bold" aria-label="Bold" className={segItemClass(0)}>
              <Bold className="size-3.5" />
            </ToggleGroupItem>
            <ToggleGroupItem value="italic" aria-label="Italic" className={segItemClass(1)}>
              <Italic className="size-3.5" />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Font size</Label>
            <NumberField value={numericValue(styleValue("fontSize"))} onCommit={(raw) => applyPx("fontSize", raw)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Line height</Label>
            <NumberField
              value={numericValue(styleValue("lineHeight"))}
              onCommit={(raw) => applyPx("lineHeight", raw)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Letter spacing</Label>
            <NumberField
              step="0.1"
              value={numericValue(styleValue("letterSpacing"))}
              onCommit={(raw) => applyPx("letterSpacing", raw)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Color</Label>
            <ColorField paint={paint} onChange={setPaint} ariaLabel="Text color" />
          </div>
        </div>
      </div>
    </section>
  );
}

function PositionSection({ selection }: { selection: EditSelection }): ReactElement {
  const { styleValue, apply } = useStyleControls(selection);
  const current = parseTransform(styleValue("transform"));

  const setAxis = (axis: "x" | "y" | "rotate", raw: string) => {
    if (raw === "") return;
    const n = Number.parseFloat(raw);
    if (!Number.isFinite(n)) return;
    apply("transform", composeTransform({ ...current, [axis]: n }));
  };

  return (
    <section className="mt-4">
      <Separator className="mb-3" />
      <h3 className={SECTION_TITLE}>Position</h3>
      <div className="grid grid-cols-3 gap-3">
        <AffixField affix="X" value={String(current.x)} onCommit={(raw) => setAxis("x", raw)} />
        <AffixField affix="Y" value={String(current.y)} onCommit={(raw) => setAxis("y", raw)} />
        <AffixField
          affix={<RotateCw className="size-3.5" />}
          value={String(current.rotate)}
          onCommit={(raw) => setAxis("rotate", raw)}
        />
      </div>
    </section>
  );
}

function AlignmentSection({ selection }: { selection: EditSelection }): ReactElement {
  const { styleValue, apply } = useStyleControls(selection);
  const active = detectBlockAlign(styleValue("marginLeft"), styleValue("marginRight"));

  const setAlign = (align: BlockAlign) => {
    const { marginLeft, marginRight } = alignToMargins(align);
    apply("marginLeft", marginLeft);
    apply("marginRight", marginRight);
  };

  return (
    <section className="mt-4">
      <h3 className={SECTION_TITLE}>Alignment</h3>
      <ToggleGroup
        type="single"
        variant="outline"
        spacing={0}
        value={active}
        onValueChange={(v) => v && setAlign(v as BlockAlign)}
        aria-label="Block alignment"
      >
        <ToggleGroupItem value="left" aria-label="Align block left" className={segItemClass(0)}>
          <AlignHorizontalJustifyStart className="size-3.5" />
        </ToggleGroupItem>
        <ToggleGroupItem value="center" aria-label="Align block center" className={segItemClass(1)}>
          <AlignHorizontalJustifyCenter className="size-3.5" />
        </ToggleGroupItem>
        <ToggleGroupItem value="right" aria-label="Align block right" className={segItemClass(2)}>
          <AlignHorizontalJustifyEnd className="size-3.5" />
        </ToggleGroupItem>
      </ToggleGroup>
    </section>
  );
}

function SpacingSection({ selection }: { selection: EditSelection }): ReactElement {
  const { styleValue, applyPx } = useStyleControls(selection);
  const applyAxis = (sides: readonly string[], raw: string) => {
    for (const side of sides) applyPx(side, raw);
  };

  return (
    <section className="mt-4">
      <h3 className={SECTION_TITLE}>Spacing</h3>
      <div className="grid grid-cols-2 gap-3">
        <AffixField
          affix="padding x"
          padClass="pl-20!"
          min="0"
          value={numericValue(styleValue("paddingLeft"))}
          onCommit={(raw) => applyAxis(["paddingLeft", "paddingRight"], raw)}
        />
        <AffixField
          affix="padding y"
          padClass="pl-20!"
          min="0"
          value={numericValue(styleValue("paddingTop"))}
          onCommit={(raw) => applyAxis(["paddingTop", "paddingBottom"], raw)}
        />
      </div>
    </section>
  );
}

function SizeSection({ selection }: { selection: EditSelection }): ReactElement {
  const { styleValue, applyPx } = useStyleControls(selection);

  return (
    <section className="mt-4">
      <h3 className={SECTION_TITLE}>Size</h3>
      <div className="grid grid-cols-2 gap-3">
        <AffixField
          affix="W"
          min="0"
          value={numericValue(styleValue("width"))}
          onCommit={(raw) => applyPx("width", raw)}
        />
        <AffixField
          affix="H"
          min="0"
          value={numericValue(styleValue("height"))}
          onCommit={(raw) => applyPx("height", raw)}
        />
      </div>
    </section>
  );
}

/** 20 MB upload cap — matches the composer attach limit. */
const IMAGE_CAP_BYTES = 20 * 1024 * 1024;

/**
 * Image-swap control (only for `<img>` selections). Uploads the picked file into
 * the artifact workspace next to the edited HTML (so the persisted source can
 * reference it relatively) and shows it live immediately via a data URL — the
 * sandboxed iframe can't load the relative ref until the inliner runs on reload.
 */
function ImageControl({ selection, sessionId }: { selection: EditSelection; sessionId: string | null }): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const setImageEdit = useEditStore((s) => s.setImageEdit);
  const editedPath = useEditStore((s) => s.editedPath);
  const imageLive = useEditStore((s) => s.imageLive);
  const [busy, setBusy] = useState(false);
  const preview = imageLive[selection.selector] ?? selection.imageSrc ?? "";

  const onPick = async (file: File) => {
    if (!sessionId || !editedPath) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Pick an image file.");
      return;
    }
    if (file.size > IMAGE_CAP_BYTES) {
      toast.error("Image exceeds the 20 MB cap.");
      return;
    }
    // The upload outlives a page change: bind it to the session it started in,
    // so it never lands on whichever page is being edited when it finishes.
    const session = useEditStore.getState().editSession;
    setBusy(true);
    try {
      const liveSrc = await blobToDataUrl(file);
      const { uploadPath, srcRef } = buildImageEditPaths(editedPath, file.name, uuid());
      await writeFile(sessionId, uploadPath, file);
      if (!setImageEdit({ selector: selection.selector, value: srcRef }, selection.imageSrc ?? "", liveSrc, session)) {
        toast.warning("You left that page before the image finished uploading, so it wasn't replaced.");
      }
    } catch {
      toast.error("Failed to upload the image.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <Label className={CONTROL_LABEL}>Image</Label>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !sessionId}
          onClick={() => inputRef.current?.click()}
          className="gap-1.5"
        >
          <Replace className="size-3.5" />
          {busy ? "Uploading…" : "Replace"}
        </Button>
      </div>
      {preview && (
        <div className="flex items-center justify-center overflow-hidden rounded-md bg-muted ring-1 ring-border">
          <img src={preview} alt="Selected" className="max-h-32 w-full object-contain" />
        </div>
      )}
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void onPick(file);
        }}
      />
    </div>
  );
}

const CORNER_PROPS = [
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
] as const;

function RadiusField({ rotate, ...number }: { rotate: number } & NumberFieldProps): ReactElement {
  return (
    <AffixField
      {...number}
      min="0"
      affix={<SquareRoundCorner className="size-3.5" style={{ transform: `rotate(${rotate}deg)` }} />}
    />
  );
}

function AppearanceSection({
  selection,
  sessionId,
}: {
  selection: EditSelection;
  sessionId: string | null;
}): ReactElement {
  const { styleValue, apply, applyPx } = useStyleControls(selection);
  const { paint, setPaint } = usePaintControl(selection, "fill");
  const [perCorner, setPerCorner] = useState(false);

  const corners = {
    tl: numericValue(styleValue("borderTopLeftRadius")),
    tr: numericValue(styleValue("borderTopRightRadius")),
    br: numericValue(styleValue("borderBottomRightRadius")),
    bl: numericValue(styleValue("borderBottomLeftRadius")),
  };
  const uniform = corners.tl === corners.tr && corners.tr === corners.br && corners.br === corners.bl ? corners.tl : "";
  const setAllCorners = (raw: string) => {
    for (const p of CORNER_PROPS) applyPx(p, raw);
  };

  return (
    <section className="mt-4">
      <Separator className="mb-3" />
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <Label className={CONTROL_LABEL}>Background</Label>
          <ColorField paint={paint} onChange={setPaint} ariaLabel="Background color" />
        </div>
        <div className="grid grid-cols-2 items-end gap-3">
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Opacity</Label>
            <NumberField
              min="0"
              max="1"
              step="0.05"
              value={numericValue(styleValue("opacity")) || "1"}
              onCommit={(raw) => raw !== "" && apply("opacity", raw)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label className={CONTROL_LABEL}>Corner radius</Label>
            <div className="flex items-center gap-1.5">
              <RadiusField rotate={0} value={uniform} onCommit={setAllCorners} className="min-w-0 flex-1" />
              <Button
                variant="outline"
                size="icon"
                aria-label="Edit each corner"
                aria-pressed={perCorner}
                onClick={() => setPerCorner((v) => !v)}
                className="shrink-0 aria-pressed:bg-muted! aria-pressed:text-foreground!"
              >
                <Scan className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
        {perCorner && (
          <div className="grid grid-cols-2 gap-1.5">
            <RadiusField rotate={0} value={corners.tl} onCommit={(r) => applyPx("borderTopLeftRadius", r)} />
            <RadiusField rotate={90} value={corners.tr} onCommit={(r) => applyPx("borderTopRightRadius", r)} />
            <RadiusField rotate={270} value={corners.bl} onCommit={(r) => applyPx("borderBottomLeftRadius", r)} />
            <RadiusField rotate={180} value={corners.br} onCommit={(r) => applyPx("borderBottomRightRadius", r)} />
          </div>
        )}
        {selection.imageSrc !== null && <ImageControl selection={selection} sessionId={sessionId} />}
      </div>
    </section>
  );
}

/**
 * Left-panel body in edit-mode — the counterpart to `CommentsPanel`. Reads the
 * selected element from `edit-store` and renders editable text, typography and
 * appearance controls (background, radius, opacity, and image swap for `<img>`).
 * Each control writes back through the store, so live apply, source persistence
 * and undo all flow from one place. Mounts the edit-mode keyboard shortcuts
 * (undo, redo, Escape), so they bind only while edit mode shows this panel.
 */
export function EditToolbar({ sessionId }: { sessionId: string | null }): ReactElement {
  const selection = useEditStore((s) => s.selection);
  useEditModeKeys();

  if (!selection) {
    return (
      <div className="flex min-h-0 flex-1 flex-col px-4 py-4">
        <EditScopeChip />
        <div className="flex flex-1 items-center justify-center px-2 text-center">
          <p className="text-muted-foreground text-sm">Click an element in the preview to edit it.</p>
        </div>
      </div>
    );
  }

  const capabilities = capabilitiesFor(selection.text);
  const hasTypography = capabilities.includes("typography");
  const hasText = selection.editableText !== null && selection.editableText.trim().length > 0;

  return (
    <div className="min-h-0 flex-1 overflow-auto px-4 py-4">
      <div className="mb-3">
        <EditScopeChip />
      </div>
      <div className="flex items-center gap-2">
        <Badge variant="secondary" className="font-mono lowercase">
          {selection.tag}
        </Badge>
        {selection.text.trim().length > 0 && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground text-sm" title={selection.text}>
            {selection.text.trim()}
          </span>
        )}
      </div>

      <TextContentSection selection={selection} />
      {hasTypography && <TypographySection selection={selection} withDivider={!hasText} />}
      <PositionSection selection={selection} />
      <AlignmentSection selection={selection} />
      <SpacingSection selection={selection} />
      <SizeSection selection={selection} />
      <AppearanceSection key={selection.selector} selection={selection} sessionId={sessionId} />
    </div>
  );
}
