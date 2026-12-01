/**
 * Composes `ConsistencyPanelData` for the project sidebar overlay.
 *
 * v1.1 scope: pulls already-shipped surfaces (consistency-assets list,
 * proposed facts, DESIGN.md chain, post-run file usage) and fills the rest
 * with empty arrays. The panel stays a pure renderer.
 */

import { useEffect, useState } from "react";
import { listConsistencyAssets } from "../api/consistency-assets";
import { type ConsistencyFact, listConsistencyFacts } from "../api/consistency-facts";
import { type DesignMdResolution, getProjectDesignMd } from "../api/design-md";
import { listTaskFileUsage, type TaskFileUsage } from "../api/file-usage";
import { type ClassifiedFile, listClassifiedFiles } from "../api/project-file-semantics";
import type {
  ConsistencyConflict,
  ConsistencyFileSemantic,
  ConsistencyPanelData,
  ConsistencySource,
  ConsistencyUsedFile,
  DesignMdChainEntry,
  ProposedFact,
} from "../components/consistency/types";

const EMPTY_FILES: ConsistencyFileSemantic[] = [];
const EMPTY_CONFLICTS: ConsistencyConflict[] = [];
const EMPTY_USED: ConsistencyUsedFile[] = [];
const EMPTY_CHAIN: DesignMdResolution = { effective: "", chain: [] };

interface UseConsistencyPanelData {
  data: ConsistencyPanelData;
  classifiedFiles: ClassifiedFile[];
  refresh: () => void;
}

const EMPTY_CLASSIFIED: ClassifiedFile[] = [];

export function useConsistencyPanelData(
  projectId: string | null,
  enabled: boolean,
  taskId?: string | null,
): UseConsistencyPanelData {
  const [facts, setFacts] = useState<ProposedFact[]>([]);
  const [hasAssets, setHasAssets] = useState(false);
  const [designMd, setDesignMd] = useState<DesignMdResolution>(EMPTY_CHAIN);
  const [usedFiles, setUsedFiles] = useState<ConsistencyUsedFile[]>(EMPTY_USED);
  const [classifiedFiles, setClassifiedFiles] = useState<ClassifiedFile[]>(EMPTY_CLASSIFIED);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!enabled || !projectId) return;
    let cancelled = false;
    const usagePromise = taskId
      ? listTaskFileUsage(taskId).catch((err) => {
          console.error("Consistency panel used-file load failed", err);
          return [] as TaskFileUsage[];
        })
      : Promise.resolve<TaskFileUsage[]>([]);
    const classifiedPromise = listClassifiedFiles(projectId).catch((err) => {
      // Fail-soft: panel still renders with the rest of the data.
      console.error("Consistency panel classified-files load failed", err);
      return [] as ClassifiedFile[];
    });

    Promise.all([
      listConsistencyFacts(projectId, "proposed"),
      listConsistencyAssets(),
      getProjectDesignMd(projectId),
      usagePromise,
      classifiedPromise,
    ])
      .then(([rawFacts, assets, md, rawUsedFiles, classified]) => {
        if (cancelled) return;
        setFacts(rawFacts.map(toProposedFact));
        setHasAssets(assets.length > 0);
        setDesignMd(md);
        setUsedFiles(toConsistencyUsedFiles(rawUsedFiles));
        setClassifiedFiles(classified);
      })
      .catch((err) => {
        // Empty state is the rendered fallback — fail-soft, log for debugging.
        console.error("Consistency panel data load failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, projectId, taskId, refreshTick]);

  const designMdChain = buildDesignMdChain(designMd);
  const sources = buildSources(designMdChain, hasAssets, facts.length);

  const data: ConsistencyPanelData = {
    sources,
    designMdChain,
    selectedFiles: EMPTY_FILES,
    conflicts: EMPTY_CONFLICTS,
    proposedFacts: facts,
    usedFiles,
  };

  return {
    data,
    classifiedFiles,
    refresh: () => setRefreshTick((n) => n + 1),
  };
}

function toProposedFact(api: ConsistencyFact): ProposedFact {
  return {
    id: api.id,
    category: api.category,
    fact: api.fact,
    status: api.status,
    proposedBy: api.proposedBy,
    confidence: api.confidence,
    createdAt: api.createdAt,
  };
}

export function toConsistencyUsedFiles(rows: TaskFileUsage[]): ConsistencyUsedFile[] {
  return rows.map((row) => ({
    fileId: row.fileId,
    fileName: row.fileName,
    usageType: row.usageType,
    phase: row.phase,
    role: row.role,
  }));
}

/**
 * Derives the panel's chain from the resolved DESIGN.md API response.
 * Folder entries (v1.1 backend) collapse to "team" for the panel — the
 * panel UI only distinguishes the two scopes the user can edit.
 *
 * Always emits a "project" entry so the user sees whether the project
 * has its own DESIGN.md or is inheriting from team.
 */
export function buildDesignMdChain(resolved: DesignMdResolution): DesignMdChainEntry[] {
  const chain: DesignMdChainEntry[] = [];
  const projectEntry = resolved.chain.find((s) => s.level === "project");
  chain.push(
    projectEntry
      ? { level: "project", hasContent: true, updatedAt: projectEntry.updatedAt }
      : { level: "project", hasContent: false },
  );
  const teamEntry = resolved.chain.find((s) => s.level === "team");
  if (teamEntry) chain.push({ level: "team", hasContent: true, updatedAt: teamEntry.updatedAt });
  return chain;
}

export function buildSources(chain: DesignMdChainEntry[], hasAssets: boolean, factCount: number): ConsistencySource[] {
  const sources: ConsistencySource[] = [];
  const projectMd = chain.find((c) => c.level === "project");
  const teamMd = chain.find((c) => c.level === "team");
  sources.push({
    kind: "project_design_md",
    label: "Project DESIGN.md",
    state: projectMd?.hasContent ? "active" : "missing",
  });
  if (teamMd?.hasContent) {
    sources.push({ kind: "team_design_md", label: "Team DESIGN.md", state: "active" });
  }
  if (hasAssets) {
    sources.push({ kind: "consistency_asset", label: "Team consistency-asset", state: "active" });
  }
  if (factCount > 0) {
    sources.push({
      kind: "memory_facts",
      label: `${factCount} proposed fact${factCount === 1 ? "" : "s"}`,
      state: "active",
    });
  }
  return sources;
}
