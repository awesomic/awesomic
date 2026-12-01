import { Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { type WorkItemAssignee, workItemsApi } from "../../api/work-items";
import { useProjectStore } from "../../stores/project-store";
import { AssigneePicker } from "../project/assignee-picker/AssigneePicker";
import { buildTalentBriefPath } from "../task-header/talent-brief-path";
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Textarea,
} from "../ui";

export function HomeTaskQuickAdd({ onRefresh }: { onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className="size-4" />
        Add task
      </Button>
      {open ? <HomeTaskQuickAddForm onClose={() => setOpen(false)} onRefresh={onRefresh} /> : null}
    </Sheet>
  );
}

function HomeTaskQuickAddForm({ onClose, onRefresh }: { onClose: () => void; onRefresh: () => void }) {
  const navigate = useNavigate();
  const projects = useProjectStore((state) => state.projects);
  const activeProject = useProjectStore((state) => state.activeProjectId);
  const isLoading = useProjectStore((state) => state.isLoading);
  const projectError = useProjectStore((state) => state.error);
  const editable = useMemo(
    () => projects.filter((project) => project.currentUserCanEdit && project.status !== "archived"),
    [projects],
  );
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState<WorkItemAssignee | null>(null);
  const [addToProject, setAddToProject] = useState(false);
  const [saved, setSaved] = useState<{ id: string; primaryChatId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = editable.find((project) => project.id === projectId);
  useEffect(() => {
    void useProjectStore.getState().fetchProjects();
  }, []);
  useEffect(() => {
    if (projectId && editable.some((project) => project.id === projectId)) return;
    setProjectId(editable.find((project) => project.id === activeProject)?.id ?? editable[0]?.id ?? "");
  }, [projectId, editable, activeProject]);
  const save = async (start: boolean) => {
    if (busy || !selected || !title.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (start && (assignee?.kind === "talent" || assignee?.kind === "match")) {
        navigate(
          buildTalentBriefPath(title, description, {
            projectId: selected.id,
            ...(assignee.preferredTalentId ? { talentId: assignee.preferredTalentId } : {}),
          }),
        );
        onClose();
        return;
      }
      let created = saved;
      if (!created) {
        const result = await workItemsApi.create({
          projectId,
          title: title.trim(),
          description: description.trim() || null,
          ...(assignee ? { assignee } : {}),
        });
        created = { id: result.workItem.id, primaryChatId: result.primaryChatId };
      }
      setSaved(created);
      onRefresh();
      if (start) {
        await workItemsApi.start(created.id, { addToProject });
        navigate(`/tasks/${created.id}`);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the task. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <SheetContent className="flex flex-col gap-5 overflow-y-auto">
      <SheetHeader>
        <SheetTitle>Add task</SheetTitle>
        <SheetDescription>Save a task now, then talk about it in its chat.</SheetDescription>
      </SheetHeader>
      <form
        className="flex min-h-0 flex-1 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save(false);
        }}
      >
        <div className="space-y-2">
          <Label htmlFor="quick-task-project">Project</Label>
          <Select
            value={projectId}
            disabled={busy || Boolean(saved) || isLoading}
            onValueChange={(id) => {
              setProjectId(id);
              setAssignee(null);
              setAddToProject(false);
            }}
          >
            <SelectTrigger id="quick-task-project">
              <SelectValue placeholder={isLoading ? "Loading projects…" : "Choose a project"} />
            </SelectTrigger>
            <SelectContent>
              {editable.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {projectError ? (
            <p role="alert" className="text-sm text-destructive">
              Could not load projects.{" "}
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => void useProjectStore.getState().fetchProjects()}
              >
                Retry
              </Button>
            </p>
          ) : !isLoading && !editable.length ? (
            <p className="text-sm text-muted-foreground">You need edit access to a project to add a task.</p>
          ) : null}
        </div>
        <div className="space-y-2">
          <Label htmlFor="quick-task-title">Title</Label>
          <Input
            id="quick-task-title"
            required
            maxLength={300}
            value={title}
            disabled={busy || Boolean(saved)}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="quick-task-description">Description</Label>
          <Textarea
            id="quick-task-description"
            maxLength={20000}
            rows={5}
            value={description}
            disabled={busy || Boolean(saved)}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What needs to be done?"
          />
        </div>
        <div className="space-y-2">
          <Label>Assign to</Label>
          <AssigneePicker
            projectId={projectId || null}
            projectName={selected?.name}
            value={assignee}
            disabled={busy || Boolean(saved) || !selected}
            onChange={(value, options) => {
              setAssignee(value);
              setAddToProject(options.addToProject);
            }}
          />
        </div>
        {saved ? (
          <p role="status" className="text-sm text-muted-foreground">
            Task saved. You can retry starting its chat without creating another task.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <SheetFooter className="mt-auto flex-row gap-2">
          <Button type="submit" variant="outline" disabled={busy || !selected || !title.trim()}>
            {saved ? "Keep saved task" : "Save"}
          </Button>
          <Button
            type="button"
            disabled={busy || !selected || !title.trim() || !description.trim() || !assignee?.kind}
            onClick={() => void save(true)}
          >
            {busy ? "Saving…" : saved ? "Retry start" : "Save & start"}
          </Button>
        </SheetFooter>
      </form>
    </SheetContent>
  );
}
