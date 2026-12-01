import {
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getMcpAvailability, type McpAvailabilityBinding } from "@/api/mcp";
import { getSkillFiles, listSkills, type Skill } from "@/api/skills";
import {
  adjustInsertionIndexForTextEdit,
  findSkillSlashToken,
  replaceSkillSlashToken,
  type SkillSlashToken,
} from "../../lib/skill-slash";
import { selectSavedSkillMarkdown } from "../../lib/skill-text-preview";
import type { ComposerApp } from "./AppChip";
import type { SkillTextPreview } from "./ComposerSkillChip";
import type { PromptComposerEditorHandle } from "./PromptComposerEditor";
import { type SlashMenuItem, useSkillSlashMenuNavigation } from "./SkillSlashMenu";

// Keep the composer aligned with POST /agent/message without coupling UI code to the worker package.
export const MAX_SELECTED_PROMPT_SKILLS = 10;
export const SELECTED_PROMPT_SKILLS_LIMIT_MESSAGE = `You can use up to ${MAX_SELECTED_PROMPT_SKILLS} skills and apps in one message.`;
/** A selected app that vanished from availability between pick and send. */
export const SELECTED_PROMPT_APP_UNAVAILABLE_MESSAGE = "App no longer available";
/** How many `/` rows the menu shows per group. */
const SLASH_SUGGESTION_LIMIT = 6;

export interface SelectedPromptSkill {
  skill: Skill;
  insertAt: number;
}

/** Snapshot of both composer selections, so an optimistic clear can be undone. */
export interface ComposerSelectionSnapshot {
  skills: SelectedPromptSkill[];
  apps: ComposerApp[];
}

/**
 * Shifts each selected skill's position across a text edit. Returns the same
 * array when no position moves, so plain typing never re-renders the menus
 * that depend on the selection.
 */
export function remapSelectedSkillInsertAt(
  current: SelectedPromptSkill[],
  previousText: string,
  nextText: string,
): SelectedPromptSkill[] {
  let changed = false;
  const next = current.map((item) => {
    const insertAt = adjustInsertionIndexForTextEdit(previousText, nextText, item.insertAt);
    if (insertAt === item.insertAt) return item;
    changed = true;
    return { ...item, insertAt };
  });
  return changed ? next : current;
}

interface UseComposerSkillsArgs {
  projectId: string | null;
  taskId?: string | null | undefined;
  value: string;
  setValue: (update: SetStateAction<string>) => void;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
}

/**
 * Availability rows are bindings, so one installation can appear under several
 * scopes. The `/` menu shows one row per installation — the first scope wins,
 * which is the order the endpoint already ranks by specificity.
 */
function toComposerApps(bindings: readonly McpAvailabilityBinding[]): ComposerApp[] {
  const apps: ComposerApp[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (!binding.enabled) continue;
    const displayName = binding.displayName ?? binding.slug;
    if (!displayName || seen.has(binding.installationId)) continue;
    seen.add(binding.installationId);
    apps.push({
      installationId: binding.installationId,
      slug: binding.slug ?? displayName,
      displayName,
      scopeType: binding.scopeType,
    });
  }
  return apps;
}

export function useComposerSkills({ projectId, taskId = null, value, setValue, editorRef }: UseComposerSkillsArgs) {
  const [projectSkills, setProjectSkills] = useState<Skill[]>([]);
  const [availableApps, setAvailableApps] = useState<ComposerApp[] | null>(null);
  const [selectedSkills, setSelectedSkills] = useState<SelectedPromptSkill[]>([]);
  const [selectedApps, setSelectedApps] = useState<ComposerApp[]>([]);
  const [slashToken, setSlashToken] = useState<SkillSlashToken | null>(null);
  const [openSkillId, setOpenSkillId] = useState<string | null>(null);
  const [skillTextPreviews, setSkillTextPreviews] = useState<Record<string, SkillTextPreview>>({});
  const inflightSkillPreviewIds = useRef(new Set<string>());
  const projectGenerationRef = useRef(0);

  useLayoutEffect(() => {
    projectGenerationRef.current += 1;
    setProjectSkills([]);
    setSelectedSkills([]);
    setSelectedApps([]);
    setSlashToken(null);
    setOpenSkillId(null);
    setSkillTextPreviews({});
    inflightSkillPreviewIds.current.clear();
    if (!projectId) {
      return;
    }
    let cancelled = false;
    void listSkills({ projectId, installed: true })
      .then((result) => {
        if (!cancelled) setProjectSkills(result.skills.filter((skill) => skill.status === "active"));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setProjectSkills([]);
          console.warn("[AgentPromptBar] failed to load project skills", err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Installed MCP apps bound to this project/task (plus the caller's own
  // user-scope rows). `null` means "not loaded yet" — never "none available",
  // which is what the pre-send availability check turns on.
  useLayoutEffect(() => {
    setAvailableApps(null);
    if (!projectId && !taskId) return;
    let cancelled = false;
    void getMcpAvailability({ projectId, taskId })
      .then((result) => {
        if (!cancelled) setAvailableApps(toComposerApps(result.bindings));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setAvailableApps([]);
          console.warn("[AgentPromptBar] failed to load available apps", err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, taskId]);

  const selectionCount = selectedSkills.length + selectedApps.length;

  const slashSuggestions = useMemo((): SlashMenuItem[] => {
    if (!slashToken) return [];
    if (selectionCount >= MAX_SELECTED_PROMPT_SKILLS) return [];
    const query = slashToken.query.toLowerCase();
    const selectedSkillIds = new Set(selectedSkills.map((item) => item.skill.id));
    const selectedAppIds = new Set(selectedApps.map((app) => app.installationId));
    const skillItems: SlashMenuItem[] = projectSkills
      .filter((skill) => !selectedSkillIds.has(skill.id))
      .filter((skill) => skill.slug.includes(query) || skill.name.toLowerCase().includes(query))
      .slice(0, SLASH_SUGGESTION_LIMIT)
      .map((skill) => ({ kind: "skill", skill }));
    const appItems: SlashMenuItem[] = (availableApps ?? [])
      .filter((app) => !selectedAppIds.has(app.installationId))
      .filter((app) => app.slug.toLowerCase().includes(query) || app.displayName.toLowerCase().includes(query))
      .slice(0, SLASH_SUGGESTION_LIMIT)
      .map((app) => ({ kind: "app", app }));
    return [...skillItems, ...appItems];
  }, [availableApps, projectSkills, selectedApps, selectedSkills, selectionCount, slashToken]);

  const refreshSlashToken = useCallback((nextValue: string, cursor: number | null) => {
    setSlashToken(cursor === null ? null : findSkillSlashToken(nextValue, cursor));
  }, []);

  /** Skills and apps share the `/` token, the placement cursor, and one limit. */
  const selectSlashItem = useCallback(
    (item: SlashMenuItem): void => {
      if (!slashToken) return;
      const alreadySelected =
        item.kind === "skill"
          ? selectedSkills.some((selected) => selected.skill.id === item.skill.id)
          : selectedApps.some((selected) => selected.installationId === item.app.installationId);
      if (!alreadySelected && selectedSkills.length + selectedApps.length >= MAX_SELECTED_PROMPT_SKILLS) return;

      const next = replaceSkillSlashToken(value, slashToken);
      if (item.kind === "skill") {
        setSelectedSkills((current) =>
          current.some((selected) => selected.skill.id === item.skill.id) ||
          current.length + selectedApps.length >= MAX_SELECTED_PROMPT_SKILLS
            ? current
            : [...current, { skill: item.skill, insertAt: next.cursor }],
        );
      } else {
        setSelectedApps((current) =>
          current.some((selected) => selected.installationId === item.app.installationId) ||
          current.length + selectedSkills.length >= MAX_SELECTED_PROMPT_SKILLS
            ? current
            : [...current, item.app],
        );
      }
      setValue(next.value);
      setSlashToken(null);
      window.requestAnimationFrame(() => {
        editorRef.current?.focus({ start: next.cursor, end: next.cursor });
      });
    },
    [editorRef, selectedApps, selectedSkills, setValue, slashToken, value],
  );

  const slashNavigation = useSkillSlashMenuNavigation(slashSuggestions, selectSlashItem);

  const removeSkill = useCallback((skillId: string): void => {
    setSelectedSkills((current) => current.filter((item) => item.skill.id !== skillId));
    setOpenSkillId((current) => (current === skillId ? null : current));
  }, []);

  const removeApp = useCallback((installationId: string): void => {
    setSelectedApps((current) => current.filter((app) => app.installationId !== installationId));
  }, []);

  const clearComposerSelection = useCallback((): void => {
    setSelectedSkills([]);
    setSelectedApps([]);
  }, []);

  const restoreComposerSelection = useCallback((snapshot: ComposerSelectionSnapshot): void => {
    setSelectedSkills(snapshot.skills);
    setSelectedApps(snapshot.apps);
  }, []);

  /**
   * Only ever true once availability has actually answered — a still-loading
   * (`null`) list must not read as "every app was uninstalled".
   */
  const unavailableSelectedAppError = useMemo((): string | null => {
    if (availableApps === null || selectedApps.length === 0) return null;
    const available = new Set(availableApps.map((app) => app.installationId));
    return selectedApps.some((app) => !available.has(app.installationId))
      ? SELECTED_PROMPT_APP_UNAVAILABLE_MESSAGE
      : null;
  }, [availableApps, selectedApps]);

  const loadSkillTextPreview = useCallback(
    (skill: Skill): void => {
      const existing = skillTextPreviews[skill.id];
      if (existing && existing.error === null) return;
      if (inflightSkillPreviewIds.current.has(skill.id)) return;

      const projectGeneration = projectGenerationRef.current;
      inflightSkillPreviewIds.current.add(skill.id);
      setSkillTextPreviews((current) => ({
        ...current,
        [skill.id]: { loading: true, error: null, path: null, text: null },
      }));
      void getSkillFiles(skill.slug, skill.latestVersionId)
        .then((result) => {
          if (projectGenerationRef.current !== projectGeneration) return;
          const selected = selectSavedSkillMarkdown(result.files, result.entrypoint);
          setSkillTextPreviews((current) => ({
            ...current,
            [skill.id]: {
              loading: false,
              error: selected.error,
              path: selected.path,
              text: selected.text,
            },
          }));
        })
        .catch((err: unknown) => {
          if (projectGenerationRef.current !== projectGeneration) return;
          setSkillTextPreviews((current) => ({
            ...current,
            [skill.id]: {
              loading: false,
              error: err instanceof Error ? err.message : String(err),
              path: null,
              text: null,
            },
          }));
        })
        .finally(() => {
          if (projectGenerationRef.current === projectGeneration) {
            inflightSkillPreviewIds.current.delete(skill.id);
          }
        });
    },
    [skillTextPreviews],
  );

  const remapSelectedInsertAt = useCallback((previousText: string, nextText: string): void => {
    setSelectedSkills((current) => remapSelectedSkillInsertAt(current, previousText, nextText));
  }, []);

  const onSlashKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): boolean => {
      if (!slashToken) return false;
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashToken(null);
        return true;
      }
      if (slashNavigation.onKeyDown(event.key, event.shiftKey)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    [slashNavigation, slashToken],
  );

  return {
    projectSkills,
    selectedSkills,
    setSelectedSkills,
    selectedApps,
    slashToken,
    setSlashToken,
    slashSuggestions,
    slashNavigation,
    openSkillId,
    setOpenSkillId,
    skillTextPreviews,
    selectSlashItem,
    removeSkill,
    removeApp,
    clearComposerSelection,
    restoreComposerSelection,
    unavailableSelectedAppError,
    loadSkillTextPreview,
    refreshSlashToken,
    remapSelectedInsertAt,
    onSlashKeyDown,
  };
}
