import { FolderOpen, FolderPlus, RotateCw, Unlink } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useAuthStore } from "../../stores/auth-store";
import { useProjectStore } from "../../stores/project-store";
import {
  Button,
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  DialogFooter,
  Input,
} from "../ui";
import { useConnectableProjects } from "./use-connectable-projects";

/**
 * The ⌘K-style project picker a group uses: the active projects the viewer can edit in the
 * group's team (read from the group, see `useConnectableProjects`), a "Create new project"
 * action, and an optional disconnect. `onPick` gets the chosen (or just created) project; a
 * thrown error's message is shown in the palette.
 */
export function ProjectPalette({
  open,
  onOpenChange,
  chatId,
  teamId,
  title,
  heading,
  excludeProjectId = null,
  disconnect = null,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chatId: string;
  teamId: string | null;
  title: string;
  heading: string;
  excludeProjectId?: string | null;
  /** The current project's name when the viewer may disconnect it. */
  disconnect?: { name: string; run: () => Promise<void> } | null;
  onPick: (project: { id: string; name: string }) => Promise<void>;
}) {
  const { list, retry } = useConnectableProjects(chatId, open);
  const createProject = useProjectStore((s) => s.createProject);
  // A new project lands in the viewer's current team, so it is offered only when that is the
  // group's team; otherwise it could never be connected here.
  const canCreateHere = useAuthStore((s) => s.user?.teamId) === teamId;
  const [query, setQuery] = useState("");
  // "Create new project" swaps the palette for a name field.
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCreating(false);
    setNewName("");
    setError(null);
  }, [open]);
  const name = query.trim();
  // Until the list answers, Enter must not fall through to Create (a duplicate of a project about
  // to appear) or Disconnect. A failed load keeps Create locked but lets Disconnect work.
  const createLocked = busy || list.status !== "ready";
  const disconnectLocked = busy || list.status === "loading";
  const editable = useMemo(() => {
    const words = name.toLowerCase();
    return list.status === "ready"
      ? list.projects.filter(
          (project) => project.id !== excludeProjectId && (!words || project.name.toLowerCase().includes(words)),
        )
      : [];
  }, [list, name, excludeProjectId]);
  // Projects load after the actions render; keep the highlight on the best project match.
  const [active, setActive] = useState("");
  const topProjectId = editable[0]?.id;
  // Closing forgets the highlight, so reopening never lands on a row (Disconnect) left from last
  // time: the top project, else cmdk's own first row.
  useEffect(() => {
    if (!open) setActive("");
    else if (topProjectId) setActive(topProjectId);
  }, [open, topProjectId]);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onOpenChange(false);
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const createAndPick = (projectName: string) =>
    run(async () => {
      let created: { id: string; name: string };
      try {
        created = await createProject({ name: projectName });
      } catch {
        throw new Error("Could not create the project. Try again.");
      }
      await onPick({ id: created.id, name: created.name });
    });
  const submitNewProject = (event: FormEvent) => {
    event.preventDefault();
    if (newName.trim() && !busy) void createAndPick(newName.trim());
  };
  const errorLine = error ? (
    <p role="alert" className="px-2.5 pt-2 text-xs text-destructive">
      {error}
    </p>
  ) : null;
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description="Agents work inside a project: its files, preview and history."
    >
      {creating ? (
        <form className="flex flex-col gap-3 p-3" onSubmit={submitNewProject}>
          <p className="text-xs font-medium text-muted-foreground">New project</p>
          <Input
            autoFocus
            aria-label="Project name"
            placeholder="Project name"
            value={newName}
            maxLength={120}
            onChange={(event) => setNewName(event.target.value)}
          />
          {errorLine}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setCreating(false)}>
              Back
            </Button>
            <Button type="submit" disabled={busy || !newName.trim()}>
              Create and connect
            </Button>
          </DialogFooter>
        </form>
      ) : (
        <Command shouldFilter={false} loop label="Projects" value={active} onValueChange={setActive}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            maxLength={120}
            placeholder={canCreateHere ? "Search projects or name a new one..." : "Search projects..."}
            aria-label="Search projects"
          />
          {/* Only the projects scroll, so the actions under them stay in view and in keyboard order. */}
          <CommandList className="max-h-none!">
            {errorLine}
            {list.status === "loading" ? (
              <p role="status" className="px-2.5 py-2 text-xs text-muted-foreground">
                Loading projects…
              </p>
            ) : list.status === "failed" ? (
              <CommandGroup>
                <p role="alert" className="px-2.5 py-2 text-xs text-destructive">
                  Could not load projects.
                </p>
                <CommandItem value="retry" onSelect={retry}>
                  <RotateCw />
                  Try again
                </CommandItem>
              </CommandGroup>
            ) : editable.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">
                {name ? `No project matches “${name}”.` : "No projects you can edit yet."}
              </p>
            ) : null}
            {editable.length > 0 ? (
              <CommandGroup heading={heading} className="no-scrollbar max-h-64 overflow-y-auto!">
                {editable.map((project) => (
                  <CommandItem
                    key={project.id}
                    value={project.id}
                    disabled={busy}
                    onSelect={() => void run(() => onPick({ id: project.id, name: project.name }))}
                  >
                    <FolderOpen />
                    <span className="truncate">{project.name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {canCreateHere ? null : (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">
                This group belongs to another team. New projects go to your current team, so they can’t be connected
                here.
              </p>
            )}
            {canCreateHere || disconnect ? <CommandSeparator /> : null}
            {canCreateHere || disconnect ? (
              <CommandGroup>
                {canCreateHere && name ? (
                  <CommandItem value="create" disabled={createLocked} onSelect={() => void createAndPick(name)}>
                    <FolderPlus />
                    <span className="truncate">Create project “{name}”</span>
                  </CommandItem>
                ) : canCreateHere ? (
                  <CommandItem value="new" disabled={createLocked} onSelect={() => setCreating(true)}>
                    <FolderPlus />
                    Create new project
                  </CommandItem>
                ) : null}
                {disconnect ? (
                  <CommandItem value="disconnect" disabled={disconnectLocked} onSelect={() => void run(disconnect.run)}>
                    <Unlink />
                    Disconnect {disconnect.name}
                  </CommandItem>
                ) : null}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      )}
    </CommandDialog>
  );
}
