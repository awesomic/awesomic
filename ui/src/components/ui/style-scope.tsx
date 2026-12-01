import { createContext, type ReactNode, useContext } from "react";

/** The shadcn style a surface renders in: Mira app-wide, Maia where a page opts in. */
export type DesignStyle = "mira" | "maia";

const StyleScopeContext = createContext<DesignStyle>("mira");

/**
 * Tells the primitives under it which style they render in. Portalled content
 * (menus, popovers, dialogs) leaves the page's DOM, so it cannot inherit the
 * page's `style-*` class; it reads this instead. The page still sets the class
 * on its own root for everything rendered in place.
 */
export function StyleScope({ style, children }: { style: DesignStyle; children: ReactNode }) {
  return <StyleScopeContext.Provider value={style}>{children}</StyleScopeContext.Provider>;
}

export function useDesignStyle(): DesignStyle {
  return useContext(StyleScopeContext);
}

/**
 * Class for the wrapper a primitive renders around its portalled content.
 * Maia keeps `style-mira` beside it so Mira's phone sizes still reach the
 * content (mira.css itself skips everything inside `style-maia`). Maia menus
 * stay light like the page, the same as its popovers and dialogs.
 */
export function portalStyleClass(style: DesignStyle): string {
  return style === "mira" ? "style-mira" : "style-mira style-maia";
}

const ThemeScopeContext = createContext<string | null>(null);

/**
 * Names the theme class (`admin-theme`) of the surface under it. Like the style above, a
 * theme set by a class on the page's root cannot reach portalled content; the primitives
 * read it here and put it on their portal wrapper, so only an overlay opened from inside
 * that surface wears it — never one opened from a pane beside it.
 */
export function ThemeScope({ themeClass, children }: { themeClass: string; children: ReactNode }) {
  return <ThemeScopeContext.Provider value={themeClass}>{children}</ThemeScopeContext.Provider>;
}

/** The class for a primitive's portal wrapper: its style, plus the theme of the surface that opened it. */
export function usePortalScopeClass(): string {
  const style = portalStyleClass(useDesignStyle());
  const theme = useContext(ThemeScopeContext);
  return theme ? `${style} ${theme}` : style;
}
