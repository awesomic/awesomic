import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";

export const STUDIO_SHORTCUTS: ReadonlyArray<{ keys: ReadonlyArray<string>; label: string }> = [
  { keys: ["?"], label: "Show this cheat sheet" },
  { keys: ["⌘", "Enter"], label: "Run the selected node" },
  { keys: ["Backspace"], label: "Delete selected node or edge" },
  { keys: ["Drag", "edge"], label: "Connect two nodes" },
  { keys: ["Drag", "node"], label: "Add from the toolbar to the canvas" },
];

export interface VideoStudioShortcutsProps {
  open: boolean;
  onClose: () => void;
}

export function VideoStudioShortcuts({ open, onClose }: VideoStudioShortcutsProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <ul className="flex flex-col gap-1.5">
          {STUDIO_SHORTCUTS.map((s) => (
            <li key={s.label} className="flex items-center justify-between text-xs text-text-secondary">
              <span>{s.label}</span>
              <span className="flex gap-1">
                {s.keys.map((k) => (
                  <kbd
                    key={k}
                    className="rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-text-primary"
                  >
                    {k}
                  </kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
        <p className="text-[11px] text-text-muted">Press Esc to close.</p>
      </DialogContent>
    </Dialog>
  );
}
