import { FolderPlusIcon, LockIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  Input,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  useIsMobile,
} from "@/components/ui";
import { cn } from "@/lib/utils";

export interface ProjectCreatePanelProps {
  open: boolean;
  /** Initial name — prefilled when user drops a file onto empty canvas. */
  initialName?: string;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (input: ProjectCreateInput) => void | Promise<void>;
}

export interface ProjectCreateInput {
  name: string;
  description?: string;
  visibility: "private" | "team";
}

const FORM_ID = "project-create-form";
const VISIBILITY_HINT_ID = "project-create-visibility-hint";

type Visibility = ProjectCreateInput["visibility"];

const VISIBILITY_HINT: Record<Visibility, string> = {
  team: "Team members can open it",
  private: "Only owners and direct collaborators",
};

export function ProjectCreatePanel({ open, initialName = "", busy, onClose, onSubmit }: ProjectCreatePanelProps) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("team");
  const nameRef = useRef<HTMLInputElement>(null);

  const isMobile = useIsMobile();

  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setDescription("");
    setVisibility("team");
    // Phones keep the keyboard down so the whole sheet stays readable; on
    // desktop, delay one frame so the dialog's enter transition doesn't fight focus.
    // Read the breakpoint from a ref: as a dependency it would re-run this reset
    // when a phone is rotated across 768px and wipe what the user had typed.
    if (!isMobileRef.current) requestAnimationFrame(() => nameRef.current?.select());
  }, [open, initialName]);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    const trimmed = description.trim();
    void onSubmit(
      trimmed ? { name: name.trim(), description: trimmed, visibility } : { name: name.trim(), visibility },
    );
  };

  // One form for both shells: a centered dialog from tablet up, a bottom sheet on phones.
  const badge = (
    <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl bg-primary text-primary-foreground phone:mb-3 phone:size-12">
      <FolderPlusIcon className="size-6" />
    </div>
  );

  const form = (
    <form id={FORM_ID} onSubmit={handleSubmit} className="mt-6 text-left">
      <div className="divide-y divide-border rounded-xl bg-muted px-5 py-1 transition-shadow focus-within:ring-1 focus-within:ring-ring/40">
        <div className="py-3">
          <label htmlFor="project-name" className="block text-xs text-muted-foreground">
            Name
          </label>
          <Input
            id="project-name"
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Untitled project"
            maxLength={200}
            disabled={busy}
            autoFocus={!isMobile}
            className="h-7! rounded-none! border-0! bg-transparent! px-0! text-base! shadow-none focus-visible:ring-0!"
          />
        </div>
        <div className="py-3">
          <label htmlFor="project-description" className="block text-xs text-muted-foreground">
            Description · optional
          </label>
          <Textarea
            id="project-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What's this project for?"
            maxLength={500}
            disabled={busy}
            className="max-h-32 min-h-14 overflow-y-auto rounded-none! border-0! bg-transparent! px-0! py-1! text-base! shadow-none focus-visible:ring-0!"
          />
        </div>
        <div className={cn("gap-4 py-3", isMobile ? "flex flex-col" : "flex items-center justify-between")}>
          <div>
            <div className="text-xs text-muted-foreground">Visibility</div>
            <div id={VISIBILITY_HINT_ID} aria-live="polite" className={cn("mt-0.5", !isMobile && "whitespace-nowrap")}>
              {VISIBILITY_HINT[visibility]}
            </div>
          </div>
          <ToggleGroup
            type="single"
            value={visibility}
            onValueChange={(next) => {
              if (next) setVisibility(next as Visibility);
            }}
            disabled={!!busy}
            variant="outline"
            aria-label="Visibility"
            aria-describedby={VISIBILITY_HINT_ID}
            className={cn(isMobile && "grid! w-full! grid-cols-2")}
          >
            <ToggleGroupItem
              value="team"
              className="h-8! gap-1.5 bg-background! px-3! data-[state=off]:hover:bg-muted! text-sm! phone:h-11! data-[state=on]:border-primary! data-[state=on]:bg-primary! data-[state=on]:text-primary-foreground!"
            >
              <UsersIcon className="size-3.5" />
              Team
            </ToggleGroupItem>
            <ToggleGroupItem
              value="private"
              className="h-8! gap-1.5 bg-background! px-3! data-[state=off]:hover:bg-muted! text-sm! phone:h-11! data-[state=on]:border-primary! data-[state=on]:bg-primary! data-[state=on]:text-primary-foreground!"
            >
              <LockIcon className="size-3.5" />
              Private
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>
    </form>
  );

  const submitLabel = busy ? "Creating…" : "Create project";

  if (!isMobile) {
    return (
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent
          showCloseButton={false}
          overlayClassName="bg-black/30! backdrop-blur-sm"
          className="max-h-[calc(100dvh-2rem)] gap-0! overflow-y-auto p-8! text-center text-sm! sm:max-w-xl!"
        >
          {badge}
          <DialogTitle className="text-xl! font-semibold! tracking-tight">Create a new project</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm!">
            Group generations and DESIGN.md context together.
          </DialogDescription>

          {form}

          <div className="mt-7 flex items-center justify-end gap-3">
            <Button variant="ghost" type="button" disabled={busy} onClick={onClose} className="h-10! px-4! text-sm!">
              Cancel
            </Button>
            <Button
              type="submit"
              form={FORM_ID}
              disabled={busy || !name.trim()}
              className="h-10! px-5! text-sm! disabled:opacity-30"
            >
              {submitLabel}
            </Button>
          </div>

          {/* Own close button (not DialogContent's) so it can be disabled while creating. */}
          <Button
            variant="secondary"
            size="icon"
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close"
            className="absolute top-4 right-4 size-9!"
          >
            <XIcon className="size-4" />
          </Button>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Drawer direction="bottom" open={open} onOpenChange={(next) => !next && onClose()}>
      <DrawerContent
        // Phones keep the keyboard down so the whole sheet stays readable.
        onOpenAutoFocus={(event) => event.preventDefault()}
        overlayClassName="bg-black/30! backdrop-blur-sm"
        // Mira caps bottom sheets at 80vh with an mt-24 gap; on short phones that
        // hides the Create button, so let the sheet grow to the content.
        style={{ maxHeight: "92dvh", marginTop: 0 }}
      >
        <div className="overflow-y-auto px-5 pt-2 pb-[max(1rem,var(--app-inset-bottom))] text-center text-sm">
          {/* A DrawerHeader keeps the badge and title part of the sheet's swipe-to-close area. */}
          <DrawerHeader className="gap-0! p-0!">
            {badge}
            <DrawerTitle className="text-xl! font-semibold! tracking-tight">Create a new project</DrawerTitle>
            <DrawerDescription className="mt-1.5 text-sm!">
              Group generations and DESIGN.md context together.
            </DrawerDescription>
          </DrawerHeader>

          {form}

          <div className="mt-5 flex flex-col gap-1">
            <Button
              type="submit"
              form={FORM_ID}
              disabled={busy || !name.trim()}
              className="h-12! text-base! disabled:opacity-30"
            >
              {submitLabel}
            </Button>
            <Button variant="ghost" type="button" disabled={busy} onClick={onClose} className="h-12! text-base!">
              Cancel
            </Button>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
