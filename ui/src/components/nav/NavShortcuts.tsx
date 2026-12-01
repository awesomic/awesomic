import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useSidebar } from "../ui";
import { keepSectionState } from "./keep-section";
import { navShortcutFor } from "./nav-shortcuts";
import type { NavSectionId } from "./section-for-path";
import type { NavSection } from "./sections";

/** Keyboard access to the rail: Cmd/Ctrl + 1…6 for the sections, Cmd/Ctrl + \ for the panel. Renders nothing. */
export function NavShortcuts({
  sections,
  targetFor,
}: {
  sections: readonly NavSection[];
  targetFor: (id: NavSectionId) => string;
}) {
  const navigate = useNavigate();
  const { toggleSidebar } = useSidebar();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = navShortcutFor(event, sections);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut.kind === "toggle-panel") toggleSidebar();
      else navigate(targetFor(shortcut.id), { viewTransition: true, state: keepSectionState(shortcut.id) });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sections, targetFor, navigate, toggleSidebar]);
  return null;
}
