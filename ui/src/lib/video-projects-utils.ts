import type { VideoProject } from "../api/video-studio";
import { getPlatformPreset } from "./video-platform-presets";

export function formatPlatformLabel(project: VideoProject): string {
  return getPlatformPreset(project.platform).label;
}

export function sortProjectsByUpdated(projects: readonly VideoProject[]): VideoProject[] {
  return [...projects].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function replaceProjectTitle(projects: readonly VideoProject[], id: string, title: string): VideoProject[] {
  return projects.map((p) => (p.id === id ? { ...p, title } : p));
}

export function removeProject(projects: readonly VideoProject[], id: string): VideoProject[] {
  return projects.filter((p) => p.id !== id);
}
