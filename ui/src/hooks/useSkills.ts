import { useEffect, useState } from "react";
import { getSkill, getSkillFiles, type ListSkillsParams, listSkills, type Skill } from "@/api/skills";

interface SkillsState {
  skills: readonly Skill[];
  loading: boolean;
  error: Error | null;
}

export function useSkills(params?: ListSkillsParams): SkillsState {
  const [state, setState] = useState<SkillsState>({ skills: [], loading: true, error: null });
  const taskId = params?.taskId ?? null;
  const projectId = params?.projectId ?? null;
  const kind = params?.kind;
  const q = params?.q;
  const sort = params?.sort;
  const installed = params?.installed;

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    listSkills({
      taskId,
      projectId,
      ...(kind ? { kind } : {}),
      ...(q !== undefined ? { q } : {}),
      ...(sort ? { sort } : {}),
      ...(installed !== undefined ? { installed } : {}),
    })
      .then((result) => {
        if (!cancelled) setState({ skills: result.skills, loading: false, error: null });
      })
      .catch((err) => {
        if (!cancelled)
          setState({ skills: [], loading: false, error: err instanceof Error ? err : new Error(String(err)) });
      });
    return () => {
      cancelled = true;
    };
  }, [installed, kind, projectId, q, sort, taskId]);

  return state;
}

interface SkillState {
  skill: Skill | null;
  loading: boolean;
  notFound: boolean;
  error: Error | null;
}

export function useSkill(
  slug: string | undefined,
  params?: { taskId?: string | null; projectId?: string | null },
): SkillState {
  const [state, setState] = useState<SkillState>({ skill: null, loading: true, notFound: false, error: null });
  const projectId = params?.projectId ?? null;
  const taskId = params?.taskId ?? null;

  useEffect(() => {
    if (!slug) {
      setState({ skill: null, loading: false, notFound: true, error: null });
      return;
    }
    let cancelled = false;
    setState({ skill: null, loading: true, notFound: false, error: null });
    getSkill(slug, { projectId, taskId })
      .then(async (skill) => {
        if (cancelled) return;
        if (!skill) {
          setState({ skill: null, loading: false, notFound: true, error: null });
          return;
        }
        if (skill.sourceKind !== "system" && skill.sourceKind !== "manual") {
          setState({ skill, loading: false, notFound: false, error: null });
          return;
        }
        // Surface the failure instead of falling back to files:[] — autosave would wipe the manifest.
        const files = await getSkillFiles(skill.slug).catch(() => null);
        if (cancelled) return;
        if (!files) {
          setState({ skill: null, loading: false, notFound: false, error: new Error("Failed to load skill files") });
          return;
        }
        setState({ skill: { ...skill, files: files.files }, loading: false, notFound: false, error: null });
      })
      .catch((err) => {
        if (!cancelled)
          setState({
            skill: null,
            loading: false,
            notFound: false,
            error: err instanceof Error ? err : new Error(String(err)),
          });
      });
    return () => {
      cancelled = true;
    };
  }, [slug, projectId, taskId]);

  return state;
}
