import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Guard for the desktop-app window drag region.
//
// In the ToDesktop/Electron shell the app header declares `app-region-drag`, which
// turns the top band of the window into the title-bar drag handle. Electron composes
// the final region as union(drag) MINUS union(no-drag), walking the DOM in DOCUMENT
// ORDER and completely blind to z-index — so painting a surface on top of the band
// carves nothing out of it. An overlay that covers the header therefore inherits the
// band: its buttons stop receiving clicks, and pressing them drags the window instead.
//
// The list of surfaces is DERIVED from the source tree, never hand-written, so a new
// full-window overlay added next month fails this test instead of quietly inheriting
// the bug. Reads files directly (no `@/` alias) to avoid the bun-test alias flake.
//
// Scan boundary, stated honestly: it reads Tailwind classes out of `className`
// expressions (including single-file class constants such as SplitView's
// `exclusivePanelClass`). A surface positioned only through an inline
// `style={{ position: "fixed" }}` or through a hand-written CSS class is invisible to
// it — `SlideFilmstrip`'s drag ghost is the one such case in the tree today.

const srcDir = resolve(import.meta.dir, "../.."); // ui/src

/** Height of the shell's drag band (`AuthenticatedStudioShell` header, `h-14`). */
const DRAG_BAND_PX = 56;
/** The band's stacking level; anything at or above it paints over the header. */
const DRAG_BAND_Z = 30;
/** Tailwind's spacing unit in px, for reading `top-<n>` as a real offset. */
const SPACING_UNIT_PX = 4;

const NO_DRAG_CLASS = "app-region-no-drag";
const DRAG_CLASS = "app-region-drag";

interface InertSurface {
  /** File under `ui/src`. */
  path: string;
  /** Classes that identify this exact surface, so a new sibling in the same file is not covered. */
  classes: readonly string[];
  reason: string;
}

interface ShellFreeRoute {
  /** File under `ui/src`, or a directory prefix ending in `/`. */
  path: string;
  reason: string;
}

/**
 * Surfaces that sit in the band on purpose and lose nothing to it. Each entry names
 * the classes that identify it, so it exempts that surface and not the file: add a
 * second overlay to one of these files and the check still fails.
 */
const INERT_SURFACES: readonly InertSurface[] = [
  {
    path: "components/split-view/SplitView.tsx",
    classes: ["cursor-col-resize"],
    reason: "Divider resize scrim: mounted only mid-drag, carries no controls, and the pointer is already captured.",
  },
  {
    path: "components/ui/sidebar.tsx",
    classes: ["cursor-col-resize", "pointer-events-none"],
    reason: "Sidebar resize scrim: `pointer-events-none` and `aria-hidden`, so there is nothing for the band to eat.",
  },
  {
    path: "pages/VideoStudioPage.tsx",
    classes: ["cursor-row-resize"],
    reason: "Row-resize scrim: mounted only mid-drag, carries no controls, and the pointer is already captured.",
  },
  {
    path: "components/shell/NetworkReconnectBanner.tsx",
    classes: ["pointer-events-none"],
    reason: "Reconnect status banner: `pointer-events-none` decoration with no interactive child.",
  },
  {
    path: "components/tabs/TabStrip.tsx",
    classes: ["border-dashed"],
    reason: "Split drop zone: a drag-only target hit by the drag itself, not by clicks. Knowingly left in the band.",
  },
  {
    path: "components/project/ProjectCreatedPrompt.tsx",
    classes: ["top-4", "right-4"],
    reason: "Project-created card: sits in the band, but every control on it is below the band. Knowingly excluded.",
  },
  {
    path: "components/home/home-card-drag-preview.tsx",
    classes: ["pointer-events-none", "shadow-2xl"],
    reason: "Home card drag ghost: `pointer-events-none`, follows the pointer mid-drag, and carries no controls.",
  },
];

/**
 * Routes that mount neither `AuthenticatedStudioShell` nor `DesktopPageFrame` (whose
 * title bar is a drag band too), so no drag band exists on the page and nothing can
 * be swallowed. Whole-file entries: the reason covers every
 * surface the route renders.
 */
const ADMIN_PAGES_SHIP = ["pages/AdminUsersPage.tsx", "pages/AdminErrorsPage.tsx"].every((page) =>
  existsSync(resolve(srcDir, page)),
);

const SHELL_FREE_ROUTES: readonly ShellFreeRoute[] = [
  {
    path: "components/marketing/",
    reason: "Marketing pages render outside AuthenticatedStudioShell — no drag band exists to carve out of.",
  },
  {
    path: "pages/PlaygroundCommentsPage.tsx",
    reason: "Dev-only standalone playground route, mounted without the studio shell.",
  },
];

// --- source scan -----------------------------------------------------------

/** Reads the string literal starting at `start`, returning its value and end offset. */
function readStringLiteral(text: string, start: number): { value: string; end: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let index = start + 1;
  let value = "";
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      value += text[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (char === quote) return { value, end: index + 1 };
    value += char;
    index += 1;
  }
  return null;
}

/** Reads the `{...}` expression starting at `start`, skipping over nested strings. */
function readBracedExpression(text: string, start: number): { value: string; end: number } | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === '"' || char === "'" || char === "`") {
      const literal = readStringLiteral(text, index);
      if (!literal) return null;
      index = literal.end;
      continue;
    }
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") {
      depth -= 1;
      if (depth === 0) return { value: text.slice(start, index + 1), end: index + 1 };
    }
    index += 1;
  }
  return null;
}

/** File-local `const X = "…classes…"`, so a shared class constant resolves like an inline string. */
function collectClassConstants(text: string): Map<string, string> {
  const constants = new Map<string, string>();
  const declaration = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*["'`]/g;
  let match = declaration.exec(text);
  while (match) {
    const literal = readStringLiteral(text, match.index + match[0].length - 1);
    const name = match[1];
    if (literal && name) constants.set(name, literal.value);
    match = declaration.exec(text);
  }
  return constants;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

interface ScannedSurface {
  file: string;
  line: number;
  /** Every class the element can carry, from all branches of its className expression. */
  classes: string[];
}

/**
 * Collects one class list per `className=` / `className:` site: all string literals in
 * the expression plus any file-local class constant it names. Conditional branches are
 * unioned on purpose — a class the element carries in any state counts.
 */
function scanClassSites(text: string, file: string): ScannedSurface[] {
  const constants = collectClassConstants(text);
  const surfaces: ScannedSurface[] = [];
  const attribute = /\bclassName\s*[:=]\s*/g;
  let match = attribute.exec(text);
  while (match) {
    const valueStart = match.index + match[0].length;
    const opener = text[valueStart];
    let expression: string | null = null;
    if (opener === '"' || opener === "'" || opener === "`") {
      const literal = readStringLiteral(text, valueStart);
      if (literal) expression = JSON.stringify(literal.value);
    } else if (opener === "{") {
      expression = readBracedExpression(text, valueStart)?.value ?? null;
    }
    if (expression) {
      const parts: string[] = [];
      let index = 0;
      while (index < expression.length) {
        const char = expression[index];
        if (char === '"' || char === "'" || char === "`") {
          const literal = readStringLiteral(expression, index);
          if (!literal) break;
          parts.push(literal.value);
          index = literal.end;
          continue;
        }
        index += 1;
      }
      for (const identifier of expression.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []) {
        const resolved = constants.get(identifier);
        if (resolved) parts.push(resolved);
      }
      surfaces.push({
        file,
        line: lineNumberAt(text, match.index),
        classes: parts
          .join(" ")
          .split(/\s+/)
          .filter(Boolean)
          // `!` is Tailwind's importance flag, and everything before the last `:` is a
          // variant prefix (`phone:`, `data-[state=open]:`) — neither changes the utility.
          .map((token) => token.replace(/!$/, ""))
          .map((token) => token.slice(token.lastIndexOf(":") + 1)),
      });
    }
    match = attribute.exec(text);
  }
  return surfaces;
}

/** Highest z-index the element declares, or `null` when it declares none. */
function declaredZIndex(classes: string[]): number | null {
  let highest: number | null = null;
  for (const token of classes) {
    const match = /^z-(?:\[(\d+)\]|(\d+))$/.exec(token);
    if (!match) continue;
    const value = Number(match[1] ?? match[2]);
    highest = highest === null ? value : Math.max(highest, value);
  }
  return highest;
}

/** The class that pins the element over the top edge of the window, if any. */
function bandAnchor(classes: string[]): string | null {
  for (const token of classes) {
    // Full-window and full-height surfaces always cover the band.
    if (token === "inset-0" || token === "inset-y-0") return token;
    if (token === "top-0" || token === "top-px") return token;
    // A top offset smaller than the band still lands inside it (`top-4` = 16px).
    const offset = /^top-(\d+(?:\.\d+)?)$/.exec(token);
    if (offset && Number(offset[1]) * SPACING_UNIT_PX < DRAG_BAND_PX) return token;
  }
  return null;
}

interface BandSurface extends ScannedSurface {
  anchor: string;
  zIndex: number | null;
  guarded: boolean;
}

function collectBandSurfaces(): BandSurface[] {
  const found: BandSurface[] = [];
  const glob = new Bun.Glob("**/*.tsx");
  for (const rel of glob.scanSync({ cwd: srcDir })) {
    if (rel.includes("__tests__") || rel.endsWith(".test.tsx")) continue;
    const text = readFileSync(resolve(srcDir, rel), "utf8");
    for (const surface of scanClassSites(text, `src/${rel}`)) {
      if (!surface.classes.includes("fixed")) continue;
      // The band itself declares `app-region-drag`; it is the thing being carved,
      // not something stacked over it.
      if (surface.classes.includes(DRAG_CLASS)) continue;
      const anchor = bandAnchor(surface.classes);
      if (!anchor) continue;
      const zIndex = declaredZIndex(surface.classes);
      // Below the band's own level the surface does not cover the header. No
      // z-index at all still counts: drag composition follows document order.
      if (zIndex !== null && zIndex < DRAG_BAND_Z) continue;
      found.push({ ...surface, anchor, zIndex, guarded: surface.classes.includes(NO_DRAG_CLASS) });
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function coversFile(entryPath: string, file: string): boolean {
  return entryPath.endsWith("/") ? file.startsWith(`src/${entryPath}`) : file === `src/${entryPath}`;
}

function matchesInertSurface(entry: InertSurface, surface: BandSurface): boolean {
  return coversFile(entry.path, surface.file) && entry.classes.every((cls) => surface.classes.includes(cls));
}

/** The documented reason this surface may stay in the band, or null when there is none. */
function exemptionReason(surface: BandSurface): string | null {
  const inert = INERT_SURFACES.find((entry) => matchesInertSurface(entry, surface));
  if (inert) return inert.reason;
  const route = SHELL_FREE_ROUTES.find((entry) => coversFile(entry.path, surface.file));
  return route ? route.reason : null;
}

const HOW_TO_FIX = [
  "A surface stacked over the desktop shell's window-drag band must opt out of it.",
  "Electron subtracts no-drag regions in DOCUMENT ORDER and ignores z-index, so painting",
  "on top of the band changes nothing: every control on this surface stops receiving",
  "clicks and dragging it moves the window instead.",
  "",
  "Fix it one of two ways:",
  `  1. add \`${NO_DRAG_CLASS}\` to the surface's ROOT element (or to the shared class`,
  "     constant it renders through, the way SplitView's `exclusivePanelClass` does); or",
  "  2. if the surface is genuinely inert — a `pointer-events-none` scrim or a transient",
  "     drag target with no controls — add it to INERT_SURFACES in this file, or, if it",
  "     belongs to a route that never mounts AuthenticatedStudioShell, to",
  "     SHELL_FREE_ROUTES. Every entry needs a one-line reason.",
].join("\n");

const bandSurfaces = collectBandSurfaces();

describe("desktop window drag-region contract", () => {
  it("every surface stacked over the drag band carries app-region-no-drag", () => {
    const unaccounted = bandSurfaces
      .filter((surface) => !surface.guarded && exemptionReason(surface) === null)
      .map(
        (surface) =>
          `${surface.file}:${surface.line} (fixed ${surface.anchor}, z-${surface.zIndex ?? "auto"})\n    ${surface.classes.join(" ")}`,
      );

    expect(unaccounted.length === 0 ? "" : `${HOW_TO_FIX}\n\nUnguarded surfaces:\n  ${unaccounted.join("\n  ")}`).toBe(
      "",
    );
  });

  it("keeps the exemption lists honest — no entry describes a surface that no longer exists", () => {
    // A stale entry is a silent hole: it would keep covering a file whose surface
    // was renamed or reshaped. Delete the entry instead of leaving it to rot.
    const stale = [
      ...INERT_SURFACES.filter((entry) => !bandSurfaces.some((surface) => matchesInertSurface(entry, surface))).map(
        (entry) => `INERT_SURFACES ${entry.path} [${entry.classes.join(" ")}]`,
      ),
      ...SHELL_FREE_ROUTES.filter((entry) => !bandSurfaces.some((surface) => coversFile(entry.path, surface.file))).map(
        (entry) => `SHELL_FREE_ROUTES ${entry.path}`,
      ),
    ];

    expect(stale).toEqual([]);
  });

  it("every exemption states a reason", () => {
    for (const entry of [...INERT_SURFACES, ...SHELL_FREE_ROUTES]) {
      expect(entry.reason.trim().length).toBeGreaterThan(20);
    }
  });

  it("the scan really reaches the surfaces it guards", () => {
    // Without this the suite could pass by finding nothing at all — a broken
    // parser would read as a clean tree.
    const guardedFiles = bandSurfaces.filter((surface) => surface.guarded).map((surface) => surface.file);

    for (const expected of [
      "src/components/canvas/PreviewFullscreenOverlay.tsx",
      "src/components/project/project-file-preview-modal.tsx",
      "src/components/ui/dialog.tsx",
      "src/components/ui/alert-dialog.tsx",
      "src/components/ui/sheet.tsx",
      "src/components/ui/drawer.tsx",
    ]) {
      expect(guardedFiles).toContain(expected);
    }

    // Both exclusive branches of SplitView reach the class through the shared
    // `exclusivePanelClass` constant, which only resolves if constant lookup works.
    expect(guardedFiles.filter((file) => file === "src/components/split-view/SplitView.tsx")).toHaveLength(2);
    expect(bandSurfaces.length).toBeGreaterThanOrEqual(ADMIN_PAGES_SHIP ? 19 : 17);
  });
});
